import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FbwError } from './errors.ts';
import { globsMayOverlap, matchGlob, normalizePosix } from './globs.ts';
import { git } from './sandbox.ts';
import type {
  CompiledMap,
  FlightRunStatus,
  RemoteTowerStoreOptions,
  TowerClearance,
  TowerClearanceDecision,
  TowerClearanceRequest,
  TowerController,
  TowerFleetEntry,
  TowerHandoffOptions,
  TowerHandoffResult,
  TowerLogEvent,
  TowerNotam,
  TowerPathCheckResult,
  TowerReleaseOptions,
  TowerRemoteResolution,
  TowerRenewOptions,
  TowerRenewResult,
  TowerServerHandle,
  TowerServerOptions,
  TowerState,
  TowerStore,
  TowerWaiter,
  TowerWaitOptions,
  VfrTrafficAssessment,
  WorktreeLaneRecord,
} from './types.ts';

const DEFAULT_LEASE_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_HOLD_WITH_WAITERS_MS = 10 * 60_000;
const WAITER_TTL_MS = 15_000;
const REMOTE_WAITER_TTL_MS = 45_000;
const WAITER_REFRESH_MS = Math.floor(WAITER_TTL_MS / 3);
const REMOTE_DEFAULT_POLL_MS = 2_000;
const TOWER_REMOTE_CONFIG_KEY = 'fbw.towerRemote';
const LOCK_STALE_MS = 30_000;

/**
 * Return a stable, privacy-preserving host identifier.
 * Honors explicit `FBW_HOST_ID` overrides; otherwise derives a deterministic
 * SHA-256 fingerprint from `os.hostname()` so local machine names never leak
 * into `refs/fbw/tower` state or remote Git repositories.
 */
export function getCurrentHostId(): string {
  const fromEnv = process.env['FBW_HOST_ID']?.trim();
  if (fromEnv) return fromEnv;
  const digest = crypto.createHash('sha256').update(os.hostname()).digest('hex').slice(0, 12);
  return `host-${digest}`;
}

/**
 * Determine whether a recorded PID is provably dead on the CURRENT host.
 * Foreign-host PIDs (and legacy remote-store records without a host) are NEVER probed
 * against the local OS process table, preventing cross-machine clearance reaping.
 */
function isDeadOnCurrentHost(
  pid: number | null | undefined,
  host: string | null | undefined,
  isRemoteStore: boolean
): boolean {
  if (typeof pid !== 'number' || pid <= 0) return false;
  const curHost = getCurrentHostId();
  if (host) {
    if (host !== curHost) return false;
    return !isPidAlive(pid);
  }
  if (isRemoteStore) return false;
  return !isPidAlive(pid);
}

function hasConfiguredGitRemote(repoRoot: string, remoteName: string): boolean {
  try {
    const out = execFileSync('git', ['config', '--get', `remote.${remoteName}.url`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function readGitConfigKey(repoRoot: string, key: string, scope?: '--local' | '--global'): string | null {
  try {
    const args = scope ? ['config', scope, '--get', key] : ['config', '--get', key];
    const out = execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function interpretTowerRemoteSetting(raw: string, repoRoot: string): string | null {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === 'local' || lower === 'none' || lower === 'off' || lower === 'false') {
    return null;
  }
  if (lower === 'auto') {
    return hasConfiguredGitRemote(repoRoot, 'origin') ? 'origin' : null;
  }
  return validateGitRemoteName(trimmed);
}

/**
 * Resolve the effective Control Tower remote for a repository with deterministic precedence:
 *   1. `--local` CLI override -> local Tower (`null`)
 *   2. Explicit `--remote <name|auto|local>` CLI flag
 *   3. `FBW_TOWER_REMOTE` environment variable
 *   4. Repo-local `git config --local fbw.towerRemote`
 *   5. Global / `includeIf` `git config fbw.towerRemote`
 *   6. Default -> local Tower (`null`)
 */
export function resolveEffectiveTowerRemote(
  repoRoot: string,
  options: { readonly cliRemote?: string | null | undefined; readonly forceLocal?: boolean | undefined } = {}
): TowerRemoteResolution {
  const absRoot = path.resolve(repoRoot);
  if (options.forceLocal) {
    return { remote: null, configured: 'local', source: 'cli-local', mode: 'local' };
  }
  if (options.cliRemote !== undefined && options.cliRemote !== null && options.cliRemote.trim().length > 0) {
    const r = interpretTowerRemoteSetting(options.cliRemote, absRoot);
    return { remote: r, configured: options.cliRemote.trim(), source: 'cli', mode: r ? 'remote' : 'local' };
  }
  const envRaw = process.env['FBW_TOWER_REMOTE'];
  if (envRaw !== undefined && envRaw.trim().length > 0) {
    const r = interpretTowerRemoteSetting(envRaw, absRoot);
    return { remote: r, configured: envRaw.trim(), source: 'env', mode: r ? 'remote' : 'local' };
  }
  const localCfg = readGitConfigKey(absRoot, TOWER_REMOTE_CONFIG_KEY, '--local');
  if (localCfg !== null) {
    const r = interpretTowerRemoteSetting(localCfg, absRoot);
    return { remote: r, configured: localCfg, source: 'repo-config', mode: r ? 'remote' : 'local' };
  }
  const effectiveCfg = readGitConfigKey(absRoot, TOWER_REMOTE_CONFIG_KEY);
  if (effectiveCfg !== null) {
    const r = interpretTowerRemoteSetting(effectiveCfg, absRoot);
    return { remote: r, configured: effectiveCfg, source: 'global-config', mode: r ? 'remote' : 'local' };
  }
  return { remote: null, configured: null, source: 'default-local', mode: 'local' };
}
const DEAD_PID_STALE_MS = 500;
const LOCK_HEARTBEAT_MS = 5_000;
const MAX_NOTAMS = 200;
const MAX_HTTP_BODY_BYTES = 64 * 1024;
const TOWER_REF = 'refs/fbw/tower';
const SAFE_ID_RE = /^[A-Za-z0-9_.:/-]+$/;
const SAFE_LANE_ID_RE = /^[A-Za-z0-9._-]+$/;
const LOOPBACK_HOSTS = new Set<string>(['127.0.0.1', '::1', 'localhost']);
const BLANKET_TOP_LEVEL_ZONES = new Set<string>([
  '.',
  '*',
  '**',
  'src',
  'tests',
  'test',
  'docs',
  'lib',
  'app',
  'apps',
  'packages',
  'crates',
  'benchmarks',
  'scripts',
  'web',
  'ui',
  'server',
  'client',
  'backend',
  'frontend',
]);

const inProcessRunwayQueues = new Map<string, Promise<void>>();

class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(limitBytes: number) {
    super(`Request body exceeded ${limitBytes} bytes`);
    this.name = 'PayloadTooLargeError';
  }
}

export function resolveGitCommonDir(repoRoot: string): string {
  const absRoot = path.resolve(repoRoot);
  try {
    const raw = git(['rev-parse', '--git-common-dir'], absRoot);
    return path.resolve(absRoot, raw);
  } catch {
    return path.join(absRoot, '.fly');
  }
}

/**
 * Resolve the canonical primary repository root from a working tree or linked
 * worktree so ephemeral subagent worktree paths never poison `TowerState.repoRoot`.
 */
export function resolveCanonicalRepoRoot(repoRoot: string): string {
  const absRoot = path.resolve(repoRoot);
  try {
    const raw = git(['rev-parse', '--git-common-dir'], absRoot);
    const commonDir = path.resolve(absRoot, raw);
    if (path.basename(commonDir) === '.git') {
      return path.dirname(commonDir);
    }
    return commonDir;
  } catch {
    return absRoot;
  }
}

/** True when a zone token claims a blanket top-level directory or root wildcard rather than a narrow file or leaf path. */
export function isBlanketTopLevelZone(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === '.' || trimmed === './' || trimmed === '*' || trimmed === '**' || trimmed === '__repo_all__') {
    return true;
  }
  let norm = normalizeZoneToken(trimmed);
  if (!norm) return true;
  if (norm.startsWith('__glob:')) norm = norm.slice(7);
  while (norm.startsWith('./')) norm = norm.slice(2);
  norm = norm.replace(/\/\*\*$/, '').replace(/\/\*$/, '');
  while (norm.length > 1 && norm.endsWith('/')) norm = norm.slice(0, -1);
  return norm.length === 0 || BLANKET_TOP_LEVEL_ZONES.has(norm);
}

/**
 * Fail-closed exclusion guard checking `FBW_EXCLUDE_PATHS` and `~/.config/git-fly/exclude`.
 * Lives in `tower.ts` so `git fly tower` commands avoid eagerly loading `map.ts`/`prover.ts`.
 */
export function checkExcludedRepoPath(repoRoot: string): {
  readonly excluded: boolean;
  readonly matchedRule: string | null;
  readonly source: string | null;
} {
  const home = (process.env['HOME'] && process.env['HOME'].trim().length > 0 ? process.env['HOME'] : os.homedir()).replace(/\/+$/, '');
  const absRepo = normalizePosix(path.resolve(repoRoot)).replace(/\/+$/, '');
  const candidates = new Set<string>([absRepo]);
  const addCandidate = (p: string): void => {
    const norm = normalizePosix(path.resolve(p)).replace(/\/+$/, '');
    if (norm) candidates.add(norm);
    try {
      const real = normalizePosix(fs.realpathSync(p)).replace(/\/+$/, '');
      if (real) candidates.add(real);
    } catch {
      // Non-existent path is still checked via resolved path
    }
  };
  addCandidate(absRepo);
  if (fs.existsSync(absRepo)) {
    addCandidate(resolveCanonicalRepoRoot(absRepo));
  }

  const expandPatterns = (raw: string): string[] => {
    let p = raw.trim();
    if (!p) return [];
    if (p === '~') p = home;
    else if (p.startsWith('~/')) p = `${home}/${p.slice(2)}`;
    const norm = normalizePosix(p).replace(/\/+$/, '');
    const out = new Set<string>([norm]);
    const firstWild = norm.search(/[*?[]/);
    if (firstWild === -1) {
      try {
        out.add(normalizePosix(fs.realpathSync(norm)).replace(/\/+$/, ''));
      } catch {}
    } else {
      const slashBefore = norm.lastIndexOf('/', firstWild);
      if (slashBefore > 0) {
        const prefix = norm.slice(0, slashBefore);
        const rest = norm.slice(slashBefore);
        try {
          const realPrefix = normalizePosix(fs.realpathSync(prefix)).replace(/\/+$/, '');
          out.add(`${realPrefix}${rest}`);
        } catch {}
      }
    }
    return [...out];
  };

  const ruleMatches = (rawPat: string): boolean => {
    for (const pat of expandPatterns(rawPat)) {
      if (!pat) continue;
      const hasWild = pat.includes('*') || pat.includes('?') || pat.includes('[');
      for (const cand of candidates) {
        if (cand === pat || cand.startsWith(`${pat}/`)) return true;
        if (hasWild && (matchGlob(pat, cand) || matchGlob(`${pat}/**`, cand))) return true;
      }
    }
    return false;
  };

  const envRaw = process.env['FBW_EXCLUDE_PATHS'] ?? '';
  if (envRaw.trim().length > 0) {
    for (const token of envRaw.split(/[\n:,]/)) {
      if (token.trim() && ruleMatches(token)) {
        return { excluded: true, matchedRule: token.trim(), source: 'FBW_EXCLUDE_PATHS' };
      }
    }
  }

  const excludeFile = path.join(home, '.config', 'git-fly', 'exclude');
  if (fs.existsSync(excludeFile)) {
    try {
      const lines = fs.readFileSync(excludeFile, 'utf8').split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        if (ruleMatches(line)) {
          return { excluded: true, matchedRule: line, source: excludeFile };
        }
      }
    } catch {
      // Ignore unreadable exclusion file
    }
  }

  return { excluded: false, matchedRule: null, source: null };
}

/** Asymmetric coverage check: returns true iff active clearance zone `zoneRaw` covers target path `pathRaw`. */
export function zoneCoversPath(zoneRaw: string, pathRaw: string): boolean {
  const z = normalizeZoneToken(zoneRaw);
  const p = normalizeZoneToken(pathRaw);
  if (!z || !p) return false;
  if (z === '__repo_all__' || z === '.' || z === '*' || z === '**') return true;
  if (z === p) return true;
  const zIsGlob = z.startsWith('__glob:') || hasGlobWildcard(z);
  if (zIsGlob) {
    const gz = z.startsWith('__glob:') ? z.slice(7) : z;
    return matchGlob(gz, p);
  }
  return p.startsWith(`${z}/`);
}

function classifyChangedFilesLocal(
  compiledMap: CompiledMap,
  files: readonly string[]
): { readonly zones: string[]; readonly uncharted: string[] } {
  const zones = new Set<string>();
  const uncharted: string[] = [];
  for (const raw of files) {
    const rel = normalizePosix(raw);
    if (!rel) continue;
    let hit = false;
    for (const z of compiledMap.zones) {
      if (z.globs.some((g) => matchGlob(g, rel))) {
        zones.add(z.name);
        hit = true;
      }
    }
    if (!hit) uncharted.push(rel);
  }
  return {
    zones: [...zones].sort(),
    uncharted: [...new Set(uncharted)].sort(),
  };
}

function emptyTowerState(repoRoot: string): TowerState {
  return {
    schema: 'fbw-tower/v2',
    repoRoot: resolveCanonicalRepoRoot(repoRoot),
    updatedAt: new Date().toISOString(),
    seq: 0,
    clearances: [],
    notams: [],
    waiters: [],
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM';
  }
}

function readLockPayload(lockPath: string): { readonly pid: number; readonly token: string; readonly ts: number } | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (
      isRecord(parsed) &&
      typeof parsed['pid'] === 'number' &&
      typeof parsed['token'] === 'string' &&
      typeof parsed['ts'] === 'number'
    ) {
      return { pid: parsed['pid'], token: parsed['token'], ts: parsed['ts'] };
    }
  } catch {}
  return null;
}

function tryRecoverStaleLock(lockPath: string): boolean {
  try {
    const st = fs.statSync(lockPath);
    const ageMs = Date.now() - st.mtimeMs;
    const payload = readLockPayload(lockPath);
    const ownerDead = payload !== null ? !isPidAlive(payload.pid) : false;
    const stale = (ownerDead && ageMs > DEAD_PID_STALE_MS) || (!ownerDead && ageMs > LOCK_STALE_MS);
    if (!stale) return false;
    // Re-check payload token right before unlink so we never stomp a freshly replaced lock
    const latest = readLockPayload(lockPath);
    if (payload && latest && latest.token !== payload.token) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function releaseLockIfOwned(lockPath: string, expectedToken: string): void {
  try {
    const payload = readLockPayload(lockPath);
    if (payload === null || payload.token === expectedToken) {
      fs.unlinkSync(lockPath);
    }
  } catch {}
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, Math.max(1, ms));
}

export function acquireExclusiveLock(lockPath: string, timeoutMs = 10_000): () => void {
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomBytes(8).toString('hex');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, ts: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return () => releaseLockIfOwned(lockPath, token);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EEXIST') throw err;
      if (tryRecoverStaleLock(lockPath)) continue;
      if (Date.now() >= deadline) {
        throw new FbwError('E_TOWER_CONFLICT', `Timed out acquiring Tower lock at ${lockPath}`);
      }
      sleepSync(15);
    }
  }
}

async function acquireExclusiveLockAsync(lockPath: string, timeoutMs = 30_000): Promise<() => void> {
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomBytes(8).toString('hex');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, ts: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      // Heartbeat keeps lock mtime fresh during long async GO_AROUND vote runs so live holders are never stomped
      const hb = setInterval(() => {
        try {
          const payload = readLockPayload(lockPath);
          if (payload?.token === token) {
            const now = new Date();
            fs.utimesSync(lockPath, now, now);
          }
        } catch {}
      }, LOCK_HEARTBEAT_MS);
      hb.unref();
      return () => {
        clearInterval(hb);
        releaseLockIfOwned(lockPath, token);
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EEXIST') throw err;
      if (tryRecoverStaleLock(lockPath)) continue;
      if (Date.now() >= deadline) {
        throw new FbwError('E_TOWER_CONFLICT', `Timed out acquiring Tower runway lock at ${lockPath}`);
      }
      await new Promise<void>((r) => setTimeout(r, 15));
    }
  }
}

function serializeTowerStateForGitRef(state: TowerState): string {
  const sanitized: TowerState = { ...state, repoRoot: '.' };
  return `${JSON.stringify(sanitized, null, 2)}\n`;
}

function mirrorTowerStateToGitRef(repoRoot: string, jsonPayload: string): void {
  try {
    const absRoot = path.resolve(repoRoot);
    git(['rev-parse', '--git-dir'], absRoot);
    const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: absRoot,
      input: jsonPayload,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{40,64}$/i.test(blobSha)) {
      git(['update-ref', TOWER_REF, blobSha], absRoot);
    }
  } catch {
    // Non-git or read-only mirror failure never breaks atomic local store
  }
}

/**
 * Parse `git diff --name-status -z` output, capturing BOTH source and destination
 * paths for renames (R*) and copies (C*) so moved-out files are never hidden.
 */
function parseNameStatusZ(raw: string): string[] {
  const tokens = raw.split('\0');
  const files: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    if (!status) {
      i += 1;
      continue;
    }
    const kind = status[0];
    if (kind === 'R' || kind === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath) files.push(normalizePosix(oldPath));
      if (newPath) files.push(normalizePosix(newPath));
      i += 3;
    } else {
      const p = tokens[i + 1];
      if (p) files.push(normalizePosix(p));
      i += 2;
    }
  }
  return [...new Set(files.filter(Boolean))].sort();
}

/**
 * Zero-dependency Git-native atomic TowerStore backed by:
 *   - `<git-common-dir>/fbw-tower/state.json` (shared across all worktrees of the repo!)
 *   - `<git-common-dir>/fbw-tower/state.lock` (POSIX O_EXCL atomic lock + PID/token-verified stale recovery)
 *   - `<git-common-dir>/fbw-tower/tower-log.ndjson` (append-only ATC telemetry log)
 *   - `refs/fbw/tower` (non-branch Git blob ref mirror for `git show refs/fbw/tower`)
 */
export class GitNativeTowerStore implements TowerStore {
  readonly kind = 'git-native';
  readonly repoRoot: string;
  readonly dir: string;
  readonly statePath: string;
  readonly lockPath: string;
  readonly logPath: string;

  constructor(repoRoot: string, customDir?: string) {
    this.repoRoot = path.resolve(repoRoot);
    const commonDir = customDir ? path.resolve(customDir) : path.join(resolveGitCommonDir(this.repoRoot), 'fbw-tower');
    this.dir = commonDir;
    this.statePath = path.join(commonDir, 'state.json');
    this.lockPath = path.join(commonDir, 'state.lock');
    this.logPath = path.join(commonDir, 'tower-log.ndjson');
  }

  private readStateUnlocked(): { readonly state: TowerState; readonly needsPersist: boolean } {
    const canonicalRoot = resolveCanonicalRepoRoot(this.repoRoot);
    if (!fs.existsSync(this.statePath)) {
      return { state: emptyTowerState(canonicalRoot), needsPersist: false };
    }
    const raw = fs.readFileSync(this.statePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed['schema'] !== 'fbw-tower/v2' ||
      !Array.isArray(parsed['clearances']) ||
      !Array.isArray(parsed['notams'])
    ) {
      throw new FbwError('E_TOWER_CONFLICT', `Corrupt Tower state file at ${this.statePath}`);
    }
    const state = parsed as unknown as TowerState;
    if (state.repoRoot !== canonicalRoot) {
      return { state: { ...state, repoRoot: canonicalRoot }, needsPersist: true };
    }
    return { state, needsPersist: false };
  }

  readState(): TowerState {
    const release = acquireExclusiveLock(this.lockPath);
    try {
      return this.readStateUnlocked().state;
    } finally {
      release();
    }
  }

  withTransaction<T>(fn: (state: TowerState) => { readonly state: TowerState; readonly result: T }): T {
    const release = acquireExclusiveLock(this.lockPath);
    try {
      const { state: current, needsPersist } = this.readStateUnlocked();
      const { state: next, result } = fn(current);
      if (next === current && !needsPersist) {
        return result;
      }
      const serialized = `${JSON.stringify(next, null, 2)}\n`;
      fs.mkdirSync(this.dir, { recursive: true });
      const tmpPath = `${this.statePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, this.statePath);
      mirrorTowerStateToGitRef(this.repoRoot, serializeTowerStateForGitRef(next));
      return result;
    } finally {
      release();
    }
  }

  appendLog(event: Omit<TowerLogEvent, 'seq' | 'ts'>): TowerLogEvent {
    const release = acquireExclusiveLock(`${this.logPath}.lock`);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      let seq = 1;
      if (fs.existsSync(this.logPath)) {
        const lines = fs.readFileSync(this.logPath, 'utf8').split('\n').filter(Boolean);
        seq = lines.length + 1;
      }
      const entry: TowerLogEvent = {
        seq,
        ts: new Date().toISOString(),
        type: event.type,
        flightId: event.flightId,
        data: event.data,
      };
      fs.appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, 'utf8');
      return entry;
    } finally {
      release();
    }
  }

  readLog(): TowerLogEvent[] {
    if (!fs.existsSync(this.logPath)) return [];
    const lines = fs.readFileSync(this.logPath, 'utf8').split('\n').filter(Boolean);
    return lines.map((line) => JSON.parse(line) as TowerLogEvent);
  }
}

const GIT_REF_SAFE_RE = /^refs\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/** Validate a Git remote name or safe URL against flag injection and `ext::` helper RCE. */
export function validateGitRemoteName(rawRemote: string): string {
  const remote = rawRemote.trim();
  if (
    !remote ||
    remote.startsWith('-') ||
    /[\x00-\x20\x7f]/.test(remote) ||
    /^[A-Za-z0-9+.-]+::/i.test(remote) ||
    /(?:^|\/)ext::/i.test(remote)
  ) {
    throw new FbwError(
      'E_CLI',
      `Invalid Git remote "${rawRemote}": must not start with "-", contain whitespace/control characters, or use remote-helper prefixes`
    );
  }
  return remote;
}

/** Validate a Git ref path strictly under `refs/`. */
export function validateGitRefName(rawRef: string): string {
  const ref = rawRef.trim();
  if (
    !GIT_REF_SAFE_RE.test(ref) ||
    ref.includes('..') ||
    ref.includes('/.') ||
    ref.endsWith('.') ||
    ref.endsWith('.lock')
  ) {
    throw new FbwError('E_CLI', `Invalid Git ref "${rawRef}": must be a safe ref under refs/`);
  }
  return ref;
}

/**
 * Serverless Distributed Control Tower store backed purely by Git Remote Compare-And-Swap (CAS):
 *   - Stores each state transition as an immutable orphan commit on `refs/fbw/tower`
 *     containing `tower-state.json` (giving `git log refs/fbw/tower` full ATC audit history!).
 *   - Uses `git push --no-verify <remote> --force-with-lease=<ref>:<expectedOid> <newCommit>:<ref>`
 *     so concurrent flights across different laptops or CI runners serialize atomically
 *     with ZERO external server, Redis, or database!
 */
/**
 * Build a Git subprocess environment with OpenSSH ControlMaster connection
 * multiplexing so repeated remote-CAS fetches/pushes, note syncs, and land
 * operations reuse a single warm TCP+SSH socket instead of paying full SSH
 * handshake latency on every Git RPC.
 *
 * Opt-out via `FBW_NO_SSH_MUX=1`; never overrides an explicit `GIT_SSH_COMMAND`.
 * Guarantees Unix domain socket `sun_path` <= 104 bytes on macOS after `%C`
 * expands to 40 hex characters PLUS OpenSSH `muxserver_listen()`'s 17-byte
 * temporary mktemp suffix (`.<16 random chars>` = 57 bytes total).
 */
export function buildGitSshMuxEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform === 'win32') return baseEnv;
  if (baseEnv['FBW_NO_SSH_MUX'] === '1' || baseEnv['GIT_SSH_COMMAND']) return baseEnv;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const customDir = baseEnv['FBW_SSH_MUX_DIR']?.trim();
  const sockDir = customDir && customDir.length > 0 ? customDir : path.join('/tmp', `gf-${uid}`);
  // macOS sun_path max is 104 bytes (103 usable + NUL).
  // OpenSSH expands %C (40 hex) + mktemp suffix ('.' + 16 chars) = 57 bytes.
  const OPENSSH_MUX_SUFFIX_BYTES = 57;
  const MAX_MUX_PATH_BYTES = 100;
  if (
    sockDir.length === 0 ||
    /[\s'"\\$`]/.test(sockDir) ||
    Buffer.byteLength(path.join(sockDir, 's-'), 'utf8') + OPENSSH_MUX_SUFFIX_BYTES > MAX_MUX_PATH_BYTES
  ) {
    return baseEnv;
  }
  try {
    if (fs.existsSync(sockDir)) {
      const pre = fs.lstatSync(sockDir);
      if (pre.isSymbolicLink() || !pre.isDirectory()) return baseEnv;
    } else {
      fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    }
    let st = fs.lstatSync(sockDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return baseEnv;
    if (typeof process.getuid === 'function' && st.uid !== uid) return baseEnv;
    if ((st.mode & 0o077) !== 0) {
      fs.chmodSync(sockDir, 0o700);
      st = fs.lstatSync(sockDir);
      if ((st.mode & 0o077) !== 0) return baseEnv;
    }
  } catch {
    return baseEnv;
  }
  const controlPath = path.join(sockDir, 's-%C');
  return {
    ...baseEnv,
    GIT_SSH_COMMAND: `ssh -o ControlMaster=auto -o ControlPersist=120 -o ControlPath=${controlPath}`,
  };
}

const TRANSIENT_GIT_TRANSPORT_RE =
  /cannot lock ref|connection closed|connection reset|kex_exchange_identification|broken pipe|could not resolve|connection timed out|operation timed out|temporary failure|unexpected disconnect|early eof/i;

export function isTransientGitTransportError(stderr: string): boolean {
  return TRANSIENT_GIT_TRANSPORT_RE.test(stderr);
}

export class GitRemoteCasTowerStore implements TowerStore {
  readonly kind = 'git-remote-cas';
  readonly repoRoot: string;
  readonly remote: string;
  readonly ref: string;
  readonly maxRetries: number;
  readonly transportRetries: number;
  readonly retryBaseDelayMs: number;
  readonly logPath: string;
  private readonly hasExplicitRetryBaseDelay: boolean;
  private readonly localLogStore: GitNativeTowerStore;

  constructor(repoRoot: string, opts: RemoteTowerStoreOptions = {}) {
    this.repoRoot = path.resolve(repoRoot);
    this.remote = validateGitRemoteName(opts.remote ?? 'origin');
    this.ref = validateGitRefName(opts.ref ?? TOWER_REF);
    this.maxRetries = Math.max(1, opts.maxRetries ?? 16);
    this.transportRetries = Math.max(1, opts.transportRetries ?? 3);
    this.hasExplicitRetryBaseDelay = opts.retryBaseDelayMs !== undefined;
    this.retryBaseDelayMs = Math.max(0, opts.retryBaseDelayMs ?? 200);
    this.localLogStore = new GitNativeTowerStore(this.repoRoot);
    this.logPath = this.localLogStore.logPath;
  }

  private gitEnv(): NodeJS.ProcessEnv {
    return buildGitSshMuxEnv({
      ...process.env,
      GIT_AUTHOR_NAME: process.env['GIT_AUTHOR_NAME'] ?? 'fbw-tower',
      GIT_AUTHOR_EMAIL: process.env['GIT_AUTHOR_EMAIL'] ?? 'tower@fly-by-wire.local',
      GIT_COMMITTER_NAME: process.env['GIT_COMMITTER_NAME'] ?? 'fbw-tower',
      GIT_COMMITTER_EMAIL: process.env['GIT_COMMITTER_EMAIL'] ?? 'tower@fly-by-wire.local',
    });
  }

  private fetchRemoteOid(): string {
    // Single network round-trip into a per-call ephemeral ref (eliminating concurrent
    // local ref lock races and FETCH_HEAD clobbering), with bounded jittered retries
    // on transient SSH/network/ref-lock errors.
    let lastStderr = '';
    const env = this.gitEnv();
    for (let attempt = 1; attempt <= this.transportRetries; attempt += 1) {
      const ephemeralRef = `refs/fbw/tmp/fetch-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
      try {
        execFileSync('git', ['fetch', '--no-tags', '--quiet', this.remote, `+${this.ref}:${ephemeralRef}`], {
          cwd: this.repoRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
        });
        return git(['rev-parse', '--verify', ephemeralRef], this.repoRoot);
      } catch (err) {
        const e = err as { stderr?: Buffer | string; message?: string };
        lastStderr = String(e.stderr ?? e.message ?? '').trim();
        if (/couldn't find remote ref|no matching remote head|remote ref does not exist/i.test(lastStderr)) {
          return '';
        }
        if (attempt < this.transportRetries && isTransientGitTransportError(lastStderr)) {
          if (this.retryBaseDelayMs > 0) {
            sleepSync(this.retryBaseDelayMs * attempt + Math.floor(Math.random() * Math.max(10, this.retryBaseDelayMs)));
          }
          continue;
        }
        throw new FbwError(
          'E_TOWER_CONFLICT',
          `Cannot reach Git remote "${this.remote}" for CAS Tower (pass --local to work offline): ${lastStderr}`
        );
      } finally {
        try {
          execFileSync('git', ['update-ref', '-d', ephemeralRef], {
            cwd: this.repoRoot,
            stdio: ['ignore', 'ignore', 'ignore'],
          });
        } catch {}
      }
    }
    throw new FbwError(
      'E_TOWER_CONFLICT',
      `Cannot reach Git remote "${this.remote}" for CAS Tower (pass --local to work offline): ${lastStderr}`
    );
  }

  private readStateFromCommit(oid: string): TowerState {
    if (!oid) return emptyTowerState(this.repoRoot);
    let raw = '';
    try {
      raw = execFileSync('git', ['show', `${oid}:tower-state.json`], {
        cwd: this.repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      // Backwards compatibility if remote ref currently points directly to a blob
      raw = execFileSync('git', ['show', oid], {
        cwd: this.repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed['schema'] !== 'fbw-tower/v2' ||
      !Array.isArray(parsed['clearances']) ||
      !Array.isArray(parsed['notams'])
    ) {
      throw new FbwError('E_TOWER_CONFLICT', `Corrupt remote Tower state at ${this.remote}:${this.ref} (${oid.slice(0, 12)})`);
    }
    return {
      ...(parsed as unknown as TowerState),
      repoRoot: resolveCanonicalRepoRoot(this.repoRoot),
    };
  }

  private buildStateCommit(parentOid: string, serializedJson: string, seq: number): string {
    const env = this.gitEnv();
    const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: this.repoRoot,
      input: serializedJson,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    }).trim();
    const treeSha = execFileSync('git', ['mktree'], {
      cwd: this.repoRoot,
      input: `100644 blob ${blobSha}\ttower-state.json\n`,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    }).trim();
    const commitArgs = ['commit-tree', treeSha];
    if (parentOid) {
      // Verify parent is actually a commit (not legacy bare blob) before setting -p
      try {
        const objType = git(['cat-file', '-t', parentOid], this.repoRoot);
        if (objType === 'commit') commitArgs.push('-p', parentOid);
      } catch {}
    }
    commitArgs.push('-m', `fbw-tower: seq=${seq}`);
    return execFileSync('git', commitArgs, {
      cwd: this.repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    }).trim();
  }

  readState(): TowerState {
    const oid = this.fetchRemoteOid();
    return this.readStateFromCommit(oid);
  }

  withTransaction<T>(fn: (state: TowerState) => { readonly state: TowerState; readonly result: T }): T {
    let lastError = 'CAS retry budget exhausted';
    for (let attempt = 1; attempt <= this.maxRetries; attempt += 1) {
      // Fetch, parse, and domain callback fail fast (never retry unreachable remotes or ownership errors!)
      const expectedOid = this.fetchRemoteOid();
      const current = this.readStateFromCommit(expectedOid);
      const { state: next, result } = fn(current);
      // Fast path: read-only transaction (e.g., getStatus with 0 expired clearances) needs zero push!
      if (next === current) {
        return result;
      }
      const serialized = serializeTowerStateForGitRef(next);
      const newCommitSha = this.buildStateCommit(expectedOid, serialized, next.seq);
      try {
        execFileSync(
          'git',
          [
            'push',
            '--no-verify',
            '--quiet',
            `--force-with-lease=${this.ref}:${expectedOid}`,
            this.remote,
            `${newCommitSha}:${this.ref}`,
          ],
          {
            cwd: this.repoRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            env: this.gitEnv(),
          }
        );
        try {
          git(['update-ref', this.ref, newCommitSha], this.repoRoot);
        } catch {}
        return result;
      } catch (err) {
        const e = err as { stderr?: Buffer | string; message?: string };
        lastError = String(e.stderr ?? e.message ?? '').trim();
        // Retry on CAS lease race / non-fast-forward rejection OR transient SSH/network/ref-lock resets;
        // fail fast on permanent auth/offline errors.
        const isCasRace = /stale info|rejected|non-fast-forward|fetch first|failed to push some refs/i.test(lastError);
        const isTransient = isTransientGitTransportError(lastError);
        if (!isCasRace && !isTransient) {
          throw new FbwError(
            'E_TOWER_CONFLICT',
            `Cannot push to Git remote "${this.remote}" for CAS Tower (pass --local to work offline): ${lastError}`
          );
        }
        if (attempt < this.maxRetries) {
          const base = isTransient
            ? this.retryBaseDelayMs
            : this.hasExplicitRetryBaseDelay
              ? this.retryBaseDelayMs
              : 60;
          if (base > 0) {
            const cap = Math.min(1500, base * 2 ** Math.min(attempt - 1, 6));
            const half = Math.floor(cap / 2);
            sleepSync(half + Math.floor(Math.random() * Math.max(1, cap - half)));
          }
        }
      }
    }
    throw new FbwError(
      'E_TOWER_CONFLICT',
      `Remote CAS push failed on ${this.remote} (${this.ref}) after ${this.maxRetries} attempts: ${lastError}`
    );
  }

  appendLog(event: Omit<TowerLogEvent, 'seq' | 'ts'>): TowerLogEvent {
    return this.localLogStore.appendLog(event);
  }

  readLog(): TowerLogEvent[] {
    return this.localLogStore.readLog();
  }
}

function normalizeZoneToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '__repo_all__' || trimmed.startsWith('__glob:')) return trimmed;
  let norm = normalizePosix(trimmed);
  while (norm.startsWith('./')) norm = norm.slice(2);
  while (norm.length > 1 && norm.endsWith('/')) norm = norm.slice(0, -1);
  return norm;
}

function hasGlobWildcard(s: string): boolean {
  return s.includes('*') || s.includes('?') || s.includes('[');
}

function zoneTokensOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizeZoneToken(aRaw);
  const b = normalizeZoneToken(bRaw);
  if (!a || !b) return false;
  if (a === '__repo_all__' || b === '__repo_all__') return true;
  if (a === b) return true;

  const aIsGlob = a.startsWith('__glob:') || hasGlobWildcard(a);
  const bIsGlob = b.startsWith('__glob:') || hasGlobWildcard(b);
  if (aIsGlob || bIsGlob) {
    const ga = a.startsWith('__glob:') ? a.slice(7) : aIsGlob ? a : `${a}/**`;
    const gb = b.startsWith('__glob:') ? b.slice(7) : bIsGlob ? b : `${b}/**`;
    if (globsMayOverlap(ga, gb)) return true;
    if (!aIsGlob && matchGlob(gb, a)) return true;
    if (!bIsGlob && matchGlob(ga, b)) return true;
    return false;
  }

  // POSIX path-ancestor containment (`src` overlaps `src/tower.ts`, while `auth` and `auth_v2` stay disjoint)
  if (b.startsWith(`${a}/`) || a.startsWith(`${b}/`)) return true;
  return false;
}

function zonesOverlap(a: readonly string[], b: readonly string[]): boolean {
  for (const za of a) {
    for (const zb of b) {
      if (zoneTokensOverlap(za, zb)) return true;
    }
  }
  return false;
}

function uniqueSorted(items: readonly string[]): string[] {
  return [...new Set(items.filter((s) => s.length > 0))].sort();
}

export function deriveFlightZonesFromMap(
  lanes: ReadonlyArray<{ readonly owns: readonly string[] }>,
  compiledMap: CompiledMap | null
): { readonly zones: string[]; readonly upstreamZones: string[] } {
  if (!compiledMap) {
    return { zones: ['__repo_all__'], upstreamZones: [] };
  }
  const zones = new Set<string>();
  for (const lane of lanes) {
    for (const ownGlob of lane.owns) {
      const norm = normalizePosix(ownGlob);
      let matchedAny = false;
      for (const z of compiledMap.zones) {
        if (z.globs.some((zg) => globsMayOverlap(norm, normalizePosix(zg)))) {
          zones.add(z.name);
          matchedAny = true;
        }
      }
      if (!matchedAny) zones.add(`__glob:${norm}`);
    }
  }
  const upstream = new Set<string>();
  for (const z of zones) {
    for (const u of compiledMap.upstream[z] ?? []) {
      if (!zones.has(u)) upstream.add(u);
    }
  }
  return {
    zones: [...zones].sort(),
    upstreamZones: [...upstream].sort(),
  };
}

/**
 * Deterministic Air Traffic Control Tower for a repository.
 * Enforces spatial + causal zone separation (CLEARED / HOLD / HOLD_FOR_WAKE),
 * TTL lease expiration, live VFR traffic classification (CLEAR / REBASE_OK / GO_AROUND),
 * NOTAM broadcast, and non-blocking serialized runway touchdown locking.
 */
export class ControlTower implements TowerController {
  readonly repoRoot: string;
  readonly store: TowerStore;
  private readonly runwayLockPath: string;

  constructor(repoRoot: string, store?: TowerStore) {
    this.repoRoot = path.resolve(repoRoot);
    this.store = store ?? new GitNativeTowerStore(this.repoRoot);
    const commonDir = resolveGitCommonDir(this.repoRoot);
    this.runwayLockPath = path.join(commonDir, 'fbw-tower', 'runway.lock');
  }

  private pruneExpired(
    state: TowerState,
    nowMs: number
  ): {
    readonly active: TowerClearance[];
    readonly expired: TowerClearance[];
    readonly activeWaiters: TowerWaiter[];
    readonly waitersPruned: number;
  } {
    const isRemote = this.store.kind === 'git-remote-cas';
    const active: TowerClearance[] = [];
    const expired: TowerClearance[] = [];
    for (const c of state.clearances) {
      const deadHolder = isDeadOnCurrentHost(c.ownerPid, c.ownerHost, isRemote);
      if (c.expiresAtMs <= nowMs || deadHolder) expired.push(c);
      else active.push(c);
    }
    const rawWaiters = state.waiters ?? [];
    const activeWaiters: TowerWaiter[] = [];
    let waitersPruned = 0;
    for (const w of rawWaiters) {
      if (w.expiresAtMs <= nowMs || isDeadOnCurrentHost(w.pid, w.host, isRemote)) {
        waitersPruned += 1;
      } else {
        activeWaiters.push(w);
      }
    }
    return { active, expired, activeWaiters, waitersPruned };
  }

  getStatus(): TowerState {
    const nowMs = Date.now();
    return this.store.withTransaction((state) => {
      const { active, expired, activeWaiters, waitersPruned } = this.pruneExpired(state, nowMs);
      if (expired.length === 0 && waitersPruned === 0) {
        return { state, result: { ...state, waiters: activeWaiters } };
      }
      const next: TowerState = {
        ...state,
        updatedAt: new Date(nowMs).toISOString(),
        seq: state.seq + 1,
        clearances: active,
        waiters: activeWaiters,
      };
      return { state: next, result: next };
    });
  }

  requestClearance(req: TowerClearanceRequest): TowerClearanceDecision {
    return this.requestClearanceInternal(req, true);
  }

  private requestClearanceInternal(req: TowerClearanceRequest, logHold: boolean): TowerClearanceDecision {
    if (!req.flightId || !SAFE_ID_RE.test(req.flightId)) {
      throw new FbwError('E_TOWER_CONFLICT', `Invalid Tower flightId "${String(req.flightId)}"`);
    }
    const normalizedZones = uniqueSorted(req.zones.map(normalizeZoneToken));
    const zones = normalizedZones.length > 0 ? normalizedZones : ['__repo_all__'];
    const upstreamZones = uniqueSorted(req.upstreamZones.map(normalizeZoneToken));
    const ttlMs = Math.max(1_000, Math.min(req.ttlMs ?? DEFAULT_LEASE_TTL_MS, 24 * 3_600_000));
    const nowMs = Date.now();

    const replaceSet = new Set<string>(
      (req.replaceFlightIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0)
    );
    for (const rid of replaceSet) {
      if (!SAFE_ID_RE.test(rid)) {
        throw new FbwError('E_TOWER_CONFLICT', `Invalid Tower replace flightId "${rid}"`);
      }
    }

    const { decision, expired, replaced } = this.store.withTransaction<{
      readonly decision: TowerClearanceDecision;
      readonly expired: TowerClearance[];
      readonly replaced: TowerClearance[];
    }>((state) => {
      const { active, expired: pruned, activeWaiters } = this.pruneExpired(state, nowMs);

      // Re-entry / prebooked EDCT slot validation (strictly verify flightId ownership!)
      if (req.existingClearanceId) {
        const existing = active.find((c) => c.id === req.existingClearanceId);
        if (!existing) {
          return {
            state: pruned.length > 0 ? { ...state, updatedAt: new Date(nowMs).toISOString(), seq: state.seq + 1, clearances: active, waiters: activeWaiters } : state,
            result: {
              expired: pruned,
              replaced: [],
              decision: {
                decision: 'HOLD' as const,
                clearance: null,
                blockers: [],
                reason: `Prebooked clearance "${req.existingClearanceId}" was not found or expired`,
              },
            },
          };
        }
        const ownerMismatch =
          existing.flightId !== req.flightId ||
          (req.missionId !== undefined && req.missionId !== null && existing.missionId !== req.missionId);
        if (ownerMismatch) {
          return {
            state: pruned.length > 0 ? { ...state, updatedAt: new Date(nowMs).toISOString(), seq: state.seq + 1, clearances: active, waiters: activeWaiters } : state,
            result: {
              expired: pruned,
              replaced: [],
              decision: {
                decision: 'HOLD' as const,
                clearance: null,
                blockers: [existing],
                reason: `Prebooked clearance "${req.existingClearanceId}" belongs to flight "${existing.flightId}", not "${req.flightId}"`,
              },
            },
          };
        }
        const missing = zones.filter((z) => !existing.zones.includes(z) && !existing.zones.includes('__repo_all__'));
        if (missing.length > 0) {
          return {
            state: pruned.length > 0 ? { ...state, updatedAt: new Date(nowMs).toISOString(), seq: state.seq + 1, clearances: active, waiters: activeWaiters } : state,
            result: {
              expired: pruned,
              replaced: [],
              decision: {
                decision: 'HOLD' as const,
                clearance: null,
                blockers: [existing],
                reason: `Prebooked clearance "${req.existingClearanceId}" does not cover requested zone(s): [${missing.join(', ')}]`,
              },
            },
          };
        }
        const refreshed: TowerClearance = {
          ...existing,
          flightName: req.flightName,
          irHash: req.irHash,
          baseSha: req.baseSha,
          initialAcquiredAtMs: existing.initialAcquiredAtMs ?? (Date.parse(existing.acquiredAt) || nowMs),
          renewCount: (existing.renewCount ?? 0) + 1,
          expiresAtMs: nowMs + ttlMs,
          expiresAt: new Date(nowMs + ttlMs).toISOString(),
        };
        const nextClearances = active.map((c) => (c.id === existing.id ? refreshed : c));
        const nextState: TowerState = {
          ...state,
          updatedAt: new Date(nowMs).toISOString(),
          seq: state.seq + 1,
          clearances: nextClearances,
          waiters: activeWaiters,
        };
        return {
          state: nextState,
          result: {
            expired: pruned,
            replaced: [],
            decision: {
              decision: 'CLEARED' as const,
              clearance: refreshed,
              blockers: [],
              reason: `Prebooked EDCT clearance ${refreshed.id} confirmed for zones [${zones.join(', ')}]`,
            },
          },
        };
      }

      // Check separation against every active flight (excluding same flightId re-request and explicitly replaced flights)
      const replaceTargets = active.filter(
        (c) => c.flightId !== req.flightId && (replaceSet.has(c.flightId) || replaceSet.has(c.id))
      );
      const reqOwner = req.owner?.trim() || null;
      const unauthorizedReplace = replaceTargets.find(
        (c) => c.owner && !req.forceReplace && reqOwner !== c.owner
      );
      if (unauthorizedReplace) {
        throw new FbwError(
          'E_TOWER_CONFLICT',
          `Ownership mismatch: cannot --replace clearance "${unauthorizedReplace.flightId}" owned by "${unauthorizedReplace.owner}" (pass matching --owner or --force)`
        );
      }
      const sameExisting = active.find((c) => c.flightId === req.flightId) ?? null;
      if (sameExisting && sameExisting.owner && !req.forceReplace && reqOwner !== sameExisting.owner) {
        throw new FbwError(
          'E_TOWER_CONFLICT',
          `Ownership mismatch: flight "${sameExisting.flightId}" is owned by "${sameExisting.owner}" (pass matching --owner or --force)`
        );
      }
      const replacedClearances = replaceTargets;
      const others = active.filter(
        (c) => c.flightId !== req.flightId && !replaceSet.has(c.flightId) && !replaceSet.has(c.id)
      );
      const overlapBlockers: TowerClearance[] = [];
      const wakeBlockers: TowerClearance[] = [];

      for (const other of others) {
        const directOverlap = zonesOverlap(zones, other.zones);
        if (directOverlap) {
          overlapBlockers.push(other);
          continue;
        }
        const upstreamWake = zonesOverlap(upstreamZones, other.zones);
        const downstreamWake = zonesOverlap(zones, other.upstreamZones);
        if (upstreamWake || downstreamWake) {
          wakeBlockers.push(other);
        }
      }

      if (overlapBlockers.length > 0) {
        const nextState: TowerState =
          pruned.length > 0
            ? { ...state, updatedAt: new Date(nowMs).toISOString(), seq: state.seq + 1, clearances: active, waiters: activeWaiters }
            : state;
        const names = overlapBlockers.map((b) => `${b.flightId}(${b.zones.join(',')})`).join('; ');
        return {
          state: nextState,
          result: {
            expired: pruned,
            replaced: [],
            decision: {
              decision: 'HOLD' as const,
              clearance: null,
              blockers: overlapBlockers,
              reason: `Direct zone overlap with active clearance(s): ${names}`,
            },
          },
        };
      }

      if (wakeBlockers.length > 0) {
        const nextState: TowerState =
          pruned.length > 0
            ? { ...state, updatedAt: new Date(nowMs).toISOString(), seq: state.seq + 1, clearances: active, waiters: activeWaiters }
            : state;
        const names = wakeBlockers.map((b) => `${b.flightId}(${b.zones.join(',')})`).join('; ');
        return {
          state: nextState,
          result: {
            expired: pruned,
            replaced: [],
            decision: {
              decision: 'HOLD_FOR_WAKE' as const,
              clearance: null,
              blockers: wakeBlockers,
              reason: `Causal wake dependency with active clearance(s): ${names}`,
            },
          },
        };
      }

      const id = `clr-${crypto.randomBytes(6).toString('hex')}`;
      const effectiveOwner = reqOwner ?? sameExisting?.owner ?? null;
      const effectiveOwnerPid =
        req.ownerPid !== undefined ? (req.ownerPid ?? null) : (sameExisting?.ownerPid ?? null);
      const effectiveOwnerHost =
        req.ownerHost?.trim() || (req.ownerPid !== undefined ? getCurrentHostId() : (sameExisting?.ownerHost ?? getCurrentHostId()));
      const clearance: TowerClearance = {
        id,
        flightId: req.flightId,
        flightName: req.flightName,
        irHash: req.irHash,
        mapHash: req.mapHash,
        baseSha: req.baseSha,
        zones,
        upstreamZones,
        acquiredAt: new Date(nowMs).toISOString(),
        initialAcquiredAtMs: sameExisting?.initialAcquiredAtMs ?? (sameExisting ? Date.parse(sameExisting.acquiredAt) || nowMs : nowMs),
        renewCount: sameExisting ? (sameExisting.renewCount ?? 0) + 1 : 0,
        ...(effectiveOwner ? { owner: effectiveOwner } : {}),
        ...(effectiveOwnerPid ? { ownerPid: effectiveOwnerPid } : {}),
        ownerHost: effectiveOwnerHost,
        expiresAt: new Date(nowMs + ttlMs).toISOString(),
        expiresAtMs: nowMs + ttlMs,
        missionId: req.missionId ?? null,
      };
      const nextState: TowerState = {
        ...state,
        updatedAt: new Date(nowMs).toISOString(),
        seq: state.seq + 1,
        clearances: [...others, clearance],
        waiters: activeWaiters,
      };
      return {
        state: nextState,
        result: {
          expired: pruned,
          replaced: replacedClearances,
          decision: {
            decision: 'CLEARED' as const,
            clearance,
            blockers: [],
            reason: `Cleared for zones [${zones.join(', ')}] (TTL ${Math.round(ttlMs / 1000)}s)`,
          },
        },
      };
    });

    for (const ex of expired) {
      this.store.appendLog({
        type: 'CLEARANCE_EXPIRED',
        flightId: ex.flightId,
        data: { clearanceId: ex.id, zones: ex.zones, expiresAt: ex.expiresAt },
      });
    }
    for (const rep of replaced) {
      this.store.appendLog({
        type: 'CLEARANCE_RELEASED',
        flightId: rep.flightId,
        data: { clearanceId: rep.id, outcome: 'REPLACED', replacedBy: req.flightId, zones: rep.zones },
      });
    }
    if (decision.decision === 'CLEARED' || logHold) {
      this.store.appendLog({
        type: decision.decision === 'CLEARED' ? 'CLEARANCE_GRANTED' : 'CLEARANCE_HELD',
        flightId: req.flightId,
        data: {
          decision: decision.decision,
          clearanceId: decision.clearance?.id ?? null,
          zones,
          upstreamZones,
          blockers: decision.blockers.map((b) => b.flightId),
          reason: decision.reason,
        },
      });
    }
    return decision;
  }

  private upsertWaiter(waiterId: string, flightId: string, zones: readonly string[], sinceMs: number): void {
    const nowMs = Date.now();
    const normZones = uniqueSorted(zones.map(normalizeZoneToken));
    const waiterTtl = this.store.kind === 'git-remote-cas' ? REMOTE_WAITER_TTL_MS : WAITER_TTL_MS;
    const entry: TowerWaiter = {
      id: waiterId,
      flightId,
      zones: normZones.length > 0 ? normZones : ['__repo_all__'],
      pid: process.pid,
      host: getCurrentHostId(),
      since: new Date(sinceMs).toISOString(),
      sinceMs,
      expiresAtMs: nowMs + waiterTtl,
    };
    try {
      this.store.withTransaction((state) => {
        const { activeWaiters } = this.pruneExpired(state, nowMs);
        const others = activeWaiters.filter((w) => w.id !== waiterId);
        return {
          state: { ...state, updatedAt: new Date(nowMs).toISOString(), waiters: [...others, entry] },
          result: undefined,
        };
      });
    } catch {
      // Waiter telemetry is best-effort and must never abort waitForClearance
    }
  }

  private removeWaiter(waiterId: string): void {
    const nowMs = Date.now();
    try {
      this.store.withTransaction((state) => {
        const { activeWaiters } = this.pruneExpired(state, nowMs);
        const remaining = activeWaiters.filter((w) => w.id !== waiterId);
        if (remaining.length === (state.waiters ?? []).length) return { state, result: undefined };
        return {
          state: { ...state, updatedAt: new Date(nowMs).toISOString(), waiters: remaining },
          result: undefined,
        };
      });
    } catch {
      // Best-effort cleanup
    }
  }

  async waitForClearance(req: TowerClearanceRequest, options: TowerWaitOptions = {}): Promise<TowerClearanceDecision> {
    const timeoutMs = Math.max(0, options.timeoutMs ?? 180_000);
    const defaultPoll = this.store.kind === 'git-remote-cas' ? REMOTE_DEFAULT_POLL_MS : 400;
    const pollMs = Math.max(25, Math.min(options.pollMs ?? defaultPoll, 10_000));
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const waiterId = `wtr-${crypto.randomBytes(5).toString('hex')}`;
    let attempt = 0;
    let registeredWaiter = false;
    let lastWaiterUpsertMs = 0;

    try {
      while (true) {
        attempt += 1;
        const decision = this.requestClearanceInternal(req, attempt === 1);
        if (decision.decision === 'CLEARED') return decision;
        const nowMs = Date.now();
        const remainingMs = deadline - nowMs;
        if (remainingMs <= 0) return decision;
        if (!registeredWaiter || nowMs - lastWaiterUpsertMs >= WAITER_REFRESH_MS) {
          this.upsertWaiter(waiterId, req.flightId, req.zones, startedAt);
          registeredWaiter = true;
          lastWaiterUpsertMs = nowMs;
        }
        options.onHold?.(decision, attempt, nowMs - startedAt);
        const earliestExpiryMs = decision.blockers.reduce(
          (min, b) => Math.min(min, Math.max(0, b.expiresAtMs - nowMs)),
          Number.POSITIVE_INFINITY
        );
        const sleepMs = Math.max(25, Math.min(pollMs, remainingMs, earliestExpiryMs + 25));
        await new Promise<void>((resolve) => setTimeout(resolve, sleepMs));
      }
    } finally {
      if (registeredWaiter) {
        this.removeWaiter(waiterId);
      }
    }
  }

  renewClearanceDetailed(
    flightId: string,
    ttlMs?: number,
    options: TowerRenewOptions = {}
  ): TowerRenewResult {
    const nowMs = Date.now();
    const effectiveTtl = Math.max(1_000, Math.min(ttlMs ?? DEFAULT_LEASE_TTL_MS, 24 * 3_600_000));
    const maxHoldMs =
      options.maxHoldMs !== undefined && Number.isFinite(options.maxHoldMs) && options.maxHoldMs > 0
        ? options.maxHoldMs
        : DEFAULT_MAX_HOLD_WITH_WAITERS_MS;
    const { result, expired } = this.store.withTransaction<{
      readonly result: TowerRenewResult;
      readonly expired: TowerClearance[];
    }>((state) => {
      const { active, expired: pruned, activeWaiters } = this.pruneExpired(state, nowMs);
      const target = active.find((c) => c.flightId === flightId || c.id === flightId) ?? null;
      if (!target) {
        const nextState: TowerState =
          pruned.length > 0
            ? { ...state, updatedAt: new Date(nowMs).toISOString(), seq: state.seq + 1, clearances: active, waiters: activeWaiters }
            : state;
        return {
          state: nextState,
          result: {
            expired: pruned,
            result: {
              ok: false,
              clearance: null,
              heldMs: 0,
              waiters: [],
              blockedByFairness: false,
              reason: `NO ACTIVE CLEARANCE FOR ${flightId}`,
            },
          },
        };
      }

      const reqOwner = options.owner?.trim() || null;
      if (target.owner && !options.force && reqOwner !== target.owner) {
        const nextState: TowerState =
          pruned.length > 0
            ? { ...state, updatedAt: new Date(nowMs).toISOString(), seq: state.seq + 1, clearances: active, waiters: activeWaiters }
            : state;
        return {
          state: nextState,
          result: {
            expired: pruned,
            result: {
              ok: false,
              clearance: target,
              heldMs: 0,
              waiters: [],
              blockedByFairness: false,
              reason: `Ownership mismatch: clearance "${target.flightId}" is owned by "${target.owner}" (pass matching --owner or --force)`,
            },
          },
        };
      }

      const initialMs = target.initialAcquiredAtMs ?? (Date.parse(target.acquiredAt) || nowMs);
      const heldMs = Math.max(0, nowMs - initialMs);
      const overlappingWaiters = activeWaiters.filter(
        (w) => w.flightId !== target.flightId && zonesOverlap(target.zones, w.zones)
      );

      if (overlappingWaiters.length > 0 && heldMs >= maxHoldMs && !options.force) {
        const nextState: TowerState =
          pruned.length > 0
            ? { ...state, updatedAt: new Date(nowMs).toISOString(), seq: state.seq + 1, clearances: active, waiters: activeWaiters }
            : state;
        const waiterIds = overlappingWaiters.map((w) => w.flightId).join(', ');
        return {
          state: nextState,
          result: {
            expired: pruned,
            result: {
              ok: false,
              clearance: target,
              heldMs,
              waiters: overlappingWaiters,
              blockedByFairness: true,
              reason: `Fairness cap reached: flight "${target.flightId}" held ${Math.round(heldMs / 1000)}s >= ${Math.round(maxHoldMs / 1000)}s while ${overlappingWaiters.length} waiter(s) queued [${waiterIds}]; release or pass --force`,
            },
          },
        };
      }

      const updated: TowerClearance = {
        ...target,
        initialAcquiredAtMs: initialMs,
        renewCount: (target.renewCount ?? 0) + 1,
        expiresAtMs: nowMs + effectiveTtl,
        expiresAt: new Date(nowMs + effectiveTtl).toISOString(),
      };
      const nextClearances = active.map((c) => (c.id === target.id ? updated : c));
      const nextState: TowerState = {
        ...state,
        updatedAt: new Date(nowMs).toISOString(),
        seq: state.seq + 1,
        clearances: nextClearances,
        waiters: activeWaiters,
      };
      return {
        state: nextState,
        result: {
          expired: pruned,
          result: {
            ok: true,
            clearance: updated,
            heldMs,
            waiters: overlappingWaiters,
            blockedByFairness: false,
            reason: `Renewed ${updated.id} until ${updated.expiresAt}`,
          },
        },
      };
    });
    for (const ex of expired) {
      this.store.appendLog({
        type: 'CLEARANCE_EXPIRED',
        flightId: ex.flightId,
        data: { clearanceId: ex.id, zones: ex.zones, expiresAt: ex.expiresAt },
      });
    }
    if (result.ok && result.clearance) {
      this.store.appendLog({
        type: 'CLEARANCE_GRANTED',
        flightId: result.clearance.flightId,
        data: {
          decision: 'RENEWED',
          clearanceId: result.clearance.id,
          zones: result.clearance.zones,
          expiresAt: result.clearance.expiresAt,
          heldMs: result.heldMs,
          renewCount: result.clearance.renewCount ?? 1,
          waiters: result.waiters.map((w) => w.flightId),
        },
      });
    }
    return result;
  }

  renewClearance(flightId: string, ttlMs?: number): TowerClearance | null {
    const detailed = this.renewClearanceDetailed(flightId, ttlMs);
    return detailed.ok ? detailed.clearance : null;
  }

  updateClearanceBase(flightId: string, newBaseSha: string): TowerClearance | null {
    const nowMs = Date.now();
    return this.store.withTransaction((state) => {
      let updated: TowerClearance | null = null;
      const nextClearances = state.clearances.map((c) => {
        if (c.flightId !== flightId) return c;
        updated = { ...c, baseSha: newBaseSha };
        return updated;
      });
      if (!updated) return { state, result: null };
      const nextState: TowerState = {
        ...state,
        updatedAt: new Date(nowMs).toISOString(),
        seq: state.seq + 1,
        clearances: nextClearances,
      };
      return { state: nextState, result: updated };
    });
  }

  handoffClearance(
    fromFlightId: string,
    toFlightId: string,
    options: TowerHandoffOptions = {}
  ): TowerHandoffResult {
    if (!toFlightId || !SAFE_ID_RE.test(toFlightId)) {
      throw new FbwError('E_TOWER_CONFLICT', `Invalid Tower handoff target flightId "${String(toFlightId)}"`);
    }
    const nowMs = Date.now();
    const effectiveTtl = Math.max(1_000, Math.min(options.ttlMs ?? DEFAULT_LEASE_TTL_MS, 24 * 3_600_000));
    const curOwner = options.owner?.trim() || null;
    const { result, expired } = this.store.withTransaction<{
      readonly result: TowerHandoffResult;
      readonly expired: TowerClearance[];
    }>((state) => {
      const { active, expired: pruned, activeWaiters } = this.pruneExpired(state, nowMs);
      const target = active.find((c) => c.flightId === fromFlightId || c.id === fromFlightId) ?? null;
      if (!target) {
        const nextState: TowerState =
          pruned.length > 0
            ? { ...state, updatedAt: new Date(nowMs).toISOString(), seq: state.seq + 1, clearances: active, waiters: activeWaiters }
            : state;
        return {
          state: nextState,
          result: {
            expired: pruned,
            result: { ok: false, fromFlightId, clearance: null, reason: `NO ACTIVE CLEARANCE FOR ${fromFlightId}` },
          },
        };
      }
      if (target.owner && !options.force && curOwner !== target.owner) {
        return {
          state,
          result: {
            expired: pruned,
            result: {
              ok: false,
              fromFlightId: target.flightId,
              clearance: target,
              reason: `Ownership mismatch: clearance "${target.flightId}" is owned by "${target.owner}" (pass matching --owner or --force)`,
            },
          },
        };
      }
      const collision = active.find((c) => c.id !== target.id && c.flightId === toFlightId);
      if (collision) {
        return {
          state,
          result: {
            expired: pruned,
            result: {
              ok: false,
              fromFlightId: target.flightId,
              clearance: null,
              reason: `Target flightId "${toFlightId}" already holds an active clearance (${collision.id})`,
            },
          },
        };
      }
      const nextOwner = options.toOwner !== undefined ? (options.toOwner?.trim() || null) : (target.owner ?? null);
      const nextPid = options.toPid !== undefined ? (options.toPid ?? null) : null;
      const handed: TowerClearance = {
        ...target,
        flightId: toFlightId,
        flightName: toFlightId,
        ...(nextOwner ? { owner: nextOwner } : { owner: undefined }),
        ...(nextPid ? { ownerPid: nextPid } : { ownerPid: undefined }),
        ownerHost: options.ownerHost?.trim() || getCurrentHostId(),
        expiresAtMs: nowMs + effectiveTtl,
        expiresAt: new Date(nowMs + effectiveTtl).toISOString(),
      };
      const nextClearances = active.map((c) => (c.id === target.id ? handed : c));
      return {
        state: {
          ...state,
          updatedAt: new Date(nowMs).toISOString(),
          seq: state.seq + 1,
          clearances: nextClearances,
          waiters: activeWaiters,
        },
        result: {
          expired: pruned,
          result: {
            ok: true,
            fromFlightId: target.flightId,
            clearance: handed,
            reason: `Handed off ${handed.id} from "${target.flightId}" to "${toFlightId}"`,
          },
        },
      };
    });
    for (const ex of expired) {
      this.store.appendLog({
        type: 'CLEARANCE_EXPIRED',
        flightId: ex.flightId,
        data: { clearanceId: ex.id, zones: ex.zones, expiresAt: ex.expiresAt },
      });
    }
    if (result.ok && result.clearance) {
      this.store.appendLog({
        type: 'CLEARANCE_GRANTED',
        flightId: result.clearance.flightId,
        data: {
          decision: 'HANDOFF',
          fromFlightId: result.fromFlightId,
          clearanceId: result.clearance.id,
          zones: result.clearance.zones,
          owner: result.clearance.owner ?? null,
          expiresAt: result.clearance.expiresAt,
        },
      });
    }
    return result;
  }

  /** Fast read-only pre-edit probe: checks if every path is covered by an active clearance (zero disk writes). */
  checkPathsCleared(
    pathsToCheck: readonly string[],
    options: { readonly flightId?: string | null | undefined; readonly owner?: string | null | undefined } = {}
  ): TowerPathCheckResult {
    const nowMs = Date.now();
    const state = this.store.readState();
    const { active } = this.pruneExpired(state, nowMs);
    const reqFlight = options.flightId?.trim() || null;
    const reqOwner = options.owner?.trim() || null;
    const canonicalRoot = resolveCanonicalRepoRoot(this.repoRoot);
    const matching = active.filter((c) => {
      if (reqFlight && c.flightId !== reqFlight && c.id !== reqFlight) return false;
      if (reqOwner && (c.owner ?? null) !== reqOwner) return false;
      return true;
    });
    const covered: string[] = [];
    const uncovered: string[] = [];
    for (const raw of pathsToCheck) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      let rel = trimmed;
      if (path.isAbsolute(trimmed)) {
        const computed = path.relative(canonicalRoot, path.resolve(trimmed));
        if (!computed.startsWith('..') && !path.isAbsolute(computed)) rel = computed;
      }
      const norm = normalizeZoneToken(rel);
      if (!norm) continue;
      const isCov = matching.some((c) => c.zones.some((z) => zoneCoversPath(z, norm)));
      if (isCov) covered.push(norm);
      else uncovered.push(norm);
    }
    return {
      ok: uncovered.length === 0 && covered.length > 0,
      repoRoot: canonicalRoot,
      covered: uniqueSorted(covered),
      uncovered: uniqueSorted(uncovered),
      matchingClearances: matching.map((c) => ({
        id: c.id,
        flightId: c.flightId,
        owner: c.owner ?? null,
        ownerHost: c.ownerHost ?? null,
        zones: c.zones,
        expiresAt: c.expiresAt,
      })),
    };
  }

  releaseClearance(
    flightId: string,
    outcome: FlightRunStatus | 'RELEASED',
    landedSha: string | null = null,
    landedZones: readonly string[] = [],
    options: TowerReleaseOptions = {}
  ): TowerClearance | null {
    const nowMs = Date.now();
    const reqOwner = options.owner?.trim() || null;
    const { released, notam } = this.store.withTransaction((state) => {
      const { active, activeWaiters } = this.pruneExpired(state, nowMs);
      const found = active.find((c) => c.flightId === flightId || c.id === flightId) ?? null;
      if (found && found.owner && !options.force && reqOwner !== found.owner) {
        throw new FbwError(
          'E_TOWER_CONFLICT',
          `Ownership mismatch: clearance "${found.flightId}" is owned by "${found.owner}" (pass matching --owner or --force)`
        );
      }
      const remaining = found ? active.filter((c) => c.id !== found.id) : active;
      let createdNotam: TowerNotam | null = null;
      const nextNotams = [...state.notams];
      if (outcome === 'LANDED' && landedSha) {
        const zones = uniqueSorted(landedZones.length > 0 ? landedZones : (found?.zones ?? []));
        createdNotam = {
          id: `ntm-${crypto.randomBytes(5).toString('hex')}`,
          ts: new Date(nowMs).toISOString(),
          kind: 'LANDED',
          flightId: found?.flightId ?? flightId,
          headSha: landedSha,
          zones,
          summary: `Flight ${found?.flightName ?? flightId} landed ${landedSha.slice(0, 8)} touching zones [${zones.join(', ')}]`,
        };
        nextNotams.push(createdNotam);
        while (nextNotams.length > MAX_NOTAMS) nextNotams.shift();
      }
      if (!found && !createdNotam) return { state, result: { released: null, notam: null } };
      const nextState: TowerState = {
        ...state,
        updatedAt: new Date(nowMs).toISOString(),
        seq: state.seq + 1,
        clearances: remaining,
        notams: nextNotams,
        waiters: activeWaiters,
      };
      return { state: nextState, result: { released: found, notam: createdNotam } };
    });

    if (released) {
      this.store.appendLog({
        type: 'CLEARANCE_RELEASED',
        flightId: released.flightId,
        data: { clearanceId: released.id, outcome, landedSha, landedZones: [...landedZones] },
      });
    }
    if (notam) {
      this.store.appendLog({
        type: 'NOTAM',
        flightId: notam.flightId,
        data: { notamId: notam.id, kind: notam.kind, headSha: notam.headSha, zones: notam.zones, summary: notam.summary },
      });
    }
    return released;
  }

  postNotam(notam: Omit<TowerNotam, 'id' | 'ts'>): TowerNotam {
    const nowMs = Date.now();
    const created: TowerNotam = {
      id: `ntm-${crypto.randomBytes(5).toString('hex')}`,
      ts: new Date(nowMs).toISOString(),
      kind: notam.kind,
      flightId: notam.flightId,
      headSha: notam.headSha,
      zones: uniqueSorted(notam.zones),
      summary: notam.summary,
    };
    this.store.withTransaction((state) => {
      const nextNotams = [...state.notams, created];
      while (nextNotams.length > MAX_NOTAMS) nextNotams.shift();
      return {
        state: {
          ...state,
          updatedAt: new Date(nowMs).toISOString(),
          seq: state.seq + 1,
          notams: nextNotams,
        },
        result: created,
      };
    });
    this.store.appendLog({
      type: 'NOTAM',
      flightId: created.flightId,
      data: { notamId: created.id, kind: created.kind, headSha: created.headSha, zones: created.zones, summary: created.summary },
    });
    return created;
  }

  checkTraffic(params: {
    readonly flightId: string;
    readonly baseSha: string;
    readonly zones: readonly string[];
    readonly upstreamZones: readonly string[];
    readonly locks: readonly string[];
    readonly compiledMap: CompiledMap | null;
    readonly repoRoot: string;
  }): VfrTrafficAssessment {
    const absRepo = path.resolve(params.repoRoot);
    const headSha = git(['rev-parse', 'HEAD'], absRepo);
    if (headSha === params.baseSha) {
      return {
        status: 'CLEAR',
        baseSha: params.baseSha,
        headSha,
        changedFiles: [],
        changedZones: [],
        affectedZones: [],
        unchartedFiles: [],
        lockTouchedFiles: [],
        reason: 'HEAD unchanged since takeoff; runway clear',
      };
    }

    // Verify true linear ancestry (catches force-push / rewound / amended HEADs!)
    let isAncestor = false;
    try {
      git(['merge-base', '--is-ancestor', params.baseSha, headSha], absRepo);
      isAncestor = true;
    } catch {
      isAncestor = false;
    }

    if (!isAncestor) {
      const reason = `HEAD ${headSha.slice(0, 8)} is not a descendant of takeoff base ${params.baseSha.slice(0, 8)} (history rewritten)`;
      this.postNotam({
        kind: 'VFR_TRAFFIC',
        flightId: params.flightId,
        headSha,
        zones: ['__history_rewritten__'],
        summary: reason,
      });
      const assessment: VfrTrafficAssessment = {
        status: 'GO_AROUND',
        baseSha: params.baseSha,
        headSha,
        changedFiles: [],
        changedZones: ['__history_rewritten__'],
        affectedZones: [...params.zones],
        unchartedFiles: [],
        lockTouchedFiles: [],
        reason,
      };
      this.store.appendLog({ type: 'VFR_CHECK', flightId: params.flightId, data: { ...assessment } });
      return assessment;
    }

    // Use --name-status -z so renames/copies include BOTH source and destination files!
    let changedFiles: string[] = [];
    try {
      const raw = git(['diff', '--name-status', '-z', `${params.baseSha}..${headSha}`], absRepo, { trim: false });
      changedFiles = parseNameStatusZ(raw);
    } catch {
      const reason = `Failed to diff ${params.baseSha.slice(0, 8)}..${headSha.slice(0, 8)}; forcing GO_AROUND`;
      const assessment: VfrTrafficAssessment = {
        status: 'GO_AROUND',
        baseSha: params.baseSha,
        headSha,
        changedFiles: [],
        changedZones: ['__diff_error__'],
        affectedZones: [...params.zones],
        unchartedFiles: [],
        lockTouchedFiles: [],
        reason,
      };
      this.store.appendLog({ type: 'VFR_CHECK', flightId: params.flightId, data: { ...assessment } });
      return assessment;
    }

    const lockTouchedFiles = changedFiles.filter((fp) => params.locks.some((lg) => matchGlob(lg, fp)));

    if (!params.compiledMap) {
      const assessment: VfrTrafficAssessment = {
        status: 'GO_AROUND',
        baseSha: params.baseSha,
        headSha,
        changedFiles,
        changedZones: ['__unmapped__'],
        affectedZones: [...params.zones],
        unchartedFiles: changedFiles,
        lockTouchedFiles,
        reason: `HEAD moved (${params.baseSha.slice(0, 8)} -> ${headSha.slice(0, 8)}) with no airspace map to prove disjointness`,
      };
      this.store.appendLog({ type: 'VFR_CHECK', flightId: params.flightId, data: { ...assessment } });
      return assessment;
    }

    const classified = classifyChangedFilesLocal(params.compiledMap, changedFiles);
    // Sensitive zones include flight's own zones, transitive UPSTREAM dependencies, AND transitive DOWNSTREAM dependents!
    const sensitiveZones = new Set<string>([...params.zones, ...params.upstreamZones]);
    for (const z of params.zones) {
      for (const dz of params.compiledMap.downstream[z] ?? []) {
        sensitiveZones.add(dz);
      }
    }
    const affectedZones = classified.zones.filter((z) => sensitiveZones.has(z));
    const causalOrUnsafe =
      affectedZones.length > 0 ||
      classified.uncharted.length > 0 ||
      lockTouchedFiles.length > 0 ||
      params.zones.includes('__repo_all__');

    const status = causalOrUnsafe ? 'GO_AROUND' : 'REBASE_OK';
    const reason = causalOrUnsafe
      ? `VFR/concurrent traffic (${params.baseSha.slice(0, 8)} -> ${headSha.slice(0, 8)}) touched sensitive zone(s) [${affectedZones.join(', ')}]${
          classified.uncharted.length > 0 ? ` / uncharted [${classified.uncharted.join(', ')}]` : ''
        }${lockTouchedFiles.length > 0 ? ` / locks [${lockTouchedFiles.join(', ')}]` : ''}; beacons invalidated -> GO_AROUND`
      : `VFR/concurrent traffic (${params.baseSha.slice(0, 8)} -> ${headSha.slice(0, 8)}) touched strictly disjoint zone(s) [${classified.zones.join(', ')}]; safe to rebase`;

    if (causalOrUnsafe) {
      this.postNotam({
        kind: 'VFR_TRAFFIC',
        flightId: params.flightId,
        headSha,
        zones: classified.zones,
        summary: reason,
      });
    }

    const assessment: VfrTrafficAssessment = {
      status,
      baseSha: params.baseSha,
      headSha,
      changedFiles,
      changedZones: classified.zones,
      affectedZones,
      unchartedFiles: classified.uncharted,
      lockTouchedFiles,
      reason,
    };
    this.store.appendLog({ type: 'VFR_CHECK', flightId: params.flightId, data: { ...assessment } });
    return assessment;
  }

  async withRunwayLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const key = path.resolve(this.runwayLockPath);
    const prev = inProcessRunwayQueues.get(key) ?? Promise.resolve();
    let releaseQueue: () => void = () => {};
    const gate = new Promise<void>((r) => {
      releaseQueue = r;
    });
    const nextChain = prev.then(() => gate);
    inProcessRunwayQueues.set(key, nextChain);

    await prev;
    let releaseFs: (() => void) | null = null;
    try {
      releaseFs = await acquireExclusiveLockAsync(key, 30_000);
      return await fn();
    } finally {
      if (releaseFs) releaseFs();
      releaseQueue();
      if (inProcessRunwayQueues.get(key) === nextChain) {
        inProcessRunwayQueues.delete(key);
      }
    }
  }
}

function timingSafeBearerMatch(expected: string, headerVal: string | undefined): boolean {
  if (!headerVal || !headerVal.startsWith('Bearer ')) return false;
  const provided = headerVal.slice('Bearer '.length);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_HTTP_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new PayloadTooLargeError(MAX_HTTP_BODY_BYTES));
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown, closeConn = false): void {
  const body = `${JSON.stringify(payload)}\n`;
  const headers: Record<string, string | number> = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  };
  if (closeConn) headers['connection'] = 'close';
  res.writeHead(status, headers);
  res.end(body);
}

/**
 * Optional zero-dependency loopback HTTP server for `git fly tower serve`.
 * Binds strictly to 127.0.0.1 by default, supports IPv6 `::1`, enforces non-empty
 * timing-safe Bearer token auth (mandatory for non-loopback binds), returns clean
 * HTTP 413 on bodies exceeding 64 KB, and exposes only typed Tower transitions.
 */
export async function startTowerServer(
  tower: ControlTower,
  opts: TowerServerOptions = {}
): Promise<TowerServerHandle> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 0;
  const rawToken = opts.token;
  if (rawToken !== undefined && rawToken !== null && rawToken.trim().length === 0) {
    throw new FbwError('E_CLI', 'Tower server Bearer token must be non-empty when provided');
  }
  const token = rawToken ?? null;
  if (!LOOPBACK_HOSTS.has(host) && !token) {
    throw new FbwError('E_CLI', `Non-loopback Tower server host "${host}" requires a non-empty Bearer token`);
  }
  const urlHost = formatHostForUrl(host);

  const server = http.createServer(async (req, res) => {
    try {
      if (token !== null && !timingSafeBearerMatch(token, req.headers.authorization)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid Bearer token' });
        return;
      }
      const url = new URL(req.url ?? '/', `http://${urlHost}`);
      const method = req.method ?? 'GET';

      if (method === 'GET' && url.pathname === '/status') {
        sendJson(res, 200, { ok: true, state: tower.getStatus() });
        return;
      }
      if (method === 'GET' && url.pathname === '/log') {
        sendJson(res, 200, { ok: true, events: tower.store.readLog() });
        return;
      }
      if (method === 'POST' && url.pathname === '/clearance') {
        const body = await readJsonBody(req);
        if (
          !isRecord(body) ||
          typeof body['flightId'] !== 'string' ||
          typeof body['flightName'] !== 'string' ||
          typeof body['irHash'] !== 'string' ||
          typeof body['baseSha'] !== 'string' ||
          !Array.isArray(body['zones']) ||
          !body['zones'].every((z): z is string => typeof z === 'string')
        ) {
          sendJson(res, 400, { ok: false, error: 'Invalid clearance request payload' });
          return;
        }
        const upRaw = body['upstreamZones'];
        if (
          upRaw !== undefined &&
          upRaw !== null &&
          (!Array.isArray(upRaw) || !upRaw.every((z): z is string => typeof z === 'string'))
        ) {
          sendJson(res, 400, { ok: false, error: 'Invalid upstreamZones: expected string array' });
          return;
        }
        const upstreamZones: string[] = Array.isArray(upRaw) ? upRaw : [];
        const exRaw = body['existingClearanceId'];
        if (exRaw !== undefined && exRaw !== null && typeof exRaw !== 'string') {
          sendJson(res, 400, { ok: false, error: 'Invalid existingClearanceId: expected string' });
          return;
        }
        const missionRaw = body['missionId'];
        if (missionRaw !== undefined && missionRaw !== null && typeof missionRaw !== 'string') {
          sendJson(res, 400, { ok: false, error: 'Invalid missionId: expected string' });
          return;
        }
        const mapHashRaw = body['mapHash'];
        if (mapHashRaw !== undefined && mapHashRaw !== null && typeof mapHashRaw !== 'string') {
          sendJson(res, 400, { ok: false, error: 'Invalid mapHash: expected string' });
          return;
        }
        const ttlRaw = body['ttlMs'];
        if (ttlRaw !== undefined && ttlRaw !== null && (typeof ttlRaw !== 'number' || !Number.isFinite(ttlRaw) || ttlRaw <= 0)) {
          sendJson(res, 400, { ok: false, error: 'Invalid ttlMs: expected finite positive number' });
          return;
        }
        const decision = tower.requestClearance({
          flightId: body['flightId'],
          flightName: body['flightName'],
          irHash: body['irHash'],
          mapHash: typeof mapHashRaw === 'string' ? mapHashRaw : null,
          baseSha: body['baseSha'],
          zones: body['zones'],
          upstreamZones,
          ttlMs: typeof ttlRaw === 'number' ? ttlRaw : undefined,
          missionId: typeof missionRaw === 'string' ? missionRaw : null,
          existingClearanceId: typeof exRaw === 'string' ? exRaw : null,
        });
        sendJson(res, decision.decision === 'CLEARED' ? 200 : 409, { ok: decision.decision === 'CLEARED', ...decision });
        return;
      }
      if (method === 'POST' && url.pathname === '/release') {
        const body = await readJsonBody(req);
        if (!isRecord(body) || typeof body['flightId'] !== 'string') {
          sendJson(res, 400, { ok: false, error: 'Missing flightId' });
          return;
        }
        const lzRaw = body['landedZones'];
        if (
          lzRaw !== undefined &&
          lzRaw !== null &&
          (!Array.isArray(lzRaw) || !lzRaw.every((z): z is string => typeof z === 'string'))
        ) {
          sendJson(res, 400, { ok: false, error: 'Invalid landedZones: expected string array' });
          return;
        }
        const shaRaw = body['landedSha'];
        if (shaRaw !== undefined && shaRaw !== null && typeof shaRaw !== 'string') {
          sendJson(res, 400, { ok: false, error: 'Invalid landedSha: expected string' });
          return;
        }
        const outcomeRaw = body['outcome'];
        const outcome: FlightRunStatus | 'RELEASED' =
          outcomeRaw === 'LANDED' || outcomeRaw === 'ABORTED' || outcomeRaw === 'MANUAL_HANDOFF' ? outcomeRaw : 'RELEASED';
        const landedZones: string[] = Array.isArray(lzRaw) ? lzRaw : [];
        const released = tower.releaseClearance(
          body['flightId'],
          outcome,
          typeof shaRaw === 'string' ? shaRaw : null,
          landedZones
        );
        sendJson(res, 200, { ok: true, released });
        return;
      }
      if (method === 'POST' && url.pathname === '/notam') {
        const body = await readJsonBody(req);
        if (!isRecord(body) || typeof body['summary'] !== 'string') {
          sendJson(res, 400, { ok: false, error: 'Missing summary' });
          return;
        }
        const zRaw = body['zones'];
        if (zRaw !== undefined && zRaw !== null && (!Array.isArray(zRaw) || !zRaw.every((z): z is string => typeof z === 'string'))) {
          sendJson(res, 400, { ok: false, error: 'Invalid zones: expected string array' });
          return;
        }
        const kindRaw = body['kind'];
        const kind =
          kindRaw === 'LANDED' || kindRaw === 'VFR_TRAFFIC' || kindRaw === 'FREEZE' || kindRaw === 'ADVISORY'
            ? kindRaw
            : 'ADVISORY';
        const zones: string[] = Array.isArray(zRaw) ? zRaw : [];
        const created = tower.postNotam({
          kind,
          flightId: typeof body['flightId'] === 'string' ? body['flightId'] : null,
          headSha: typeof body['headSha'] === 'string' ? body['headSha'] : null,
          zones,
          summary: body['summary'],
        });
        sendJson(res, 201, { ok: true, notam: created });
        return;
      }
      sendJson(res, 404, { ok: false, error: `Unknown endpoint ${method} ${url.pathname}` });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { ok: false, error: err.message }, true);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { ok: false, error: msg });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : port;
  return {
    host,
    port: actualPort,
    url: `http://${urlHost}:${actualPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/**
 * Typed HTTP client talking to a live `git fly tower serve` endpoint.
 */
export class HttpTowerClient {
  readonly baseUrl: string;
  private readonly token: string | null;

  constructor(baseUrl: string, token: string | null = null) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  private async requestJson<T>(method: 'GET' | 'POST', pathname: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.token) headers['authorization'] = `Bearer ${this.token}`;
    let payload: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
    });
    const text = await res.text();
    const parsed = JSON.parse(text) as T;
    return parsed;
  }

  async getStatus(): Promise<{ readonly ok: boolean; readonly state: TowerState }> {
    return await this.requestJson('GET', '/status');
  }

  async requestClearance(req: TowerClearanceRequest): Promise<TowerClearanceDecision & { readonly ok: boolean }> {
    return await this.requestJson('POST', '/clearance', req);
  }

  async releaseClearance(
    flightId: string,
    outcome: FlightRunStatus | 'RELEASED',
    landedSha: string | null = null,
    landedZones: readonly string[] = []
  ): Promise<{ readonly ok: boolean; readonly released: TowerClearance | null }> {
    return await this.requestJson('POST', '/release', { flightId, outcome, landedSha, landedZones });
  }

  async postNotam(notam: Omit<TowerNotam, 'id' | 'ts'>): Promise<{ readonly ok: boolean; readonly notam: TowerNotam }> {
    return await this.requestJson('POST', '/notam', notam);
  }
}

// ============================================================================
// Ad-Hoc Worktree Lane Registry & Cross-Repo Tower Fleet Scanner
// ============================================================================

export function validateLaneId(raw: string): string {
  const id = raw.trim();
  if (!id || id === '.' || id === '..' || !SAFE_LANE_ID_RE.test(id)) {
    throw new FbwError(
      'E_CLI',
      `Invalid lane id "${raw}": must match [A-Za-z0-9._-]+ with no path separators`
    );
  }
  return id;
}

export class WorktreeLaneRegistry {
  readonly repoRoot: string;
  readonly commonDir: string;
  readonly registryPath: string;
  readonly lockPath: string;
  readonly lanesBaseDir: string;

  constructor(repoRoot: string) {
    this.repoRoot = resolveCanonicalRepoRoot(repoRoot);
    this.commonDir = resolveGitCommonDir(this.repoRoot);
    this.registryPath = path.join(this.commonDir, 'fbw-tower', 'lanes.json');
    this.lockPath = path.join(this.commonDir, 'fbw-tower', 'lanes.lock');
    this.lanesBaseDir = path.join(this.commonDir, 'fbw-lanes');
  }

  private readUnlocked(): WorktreeLaneRecord[] {
    if (!fs.existsSync(this.registryPath)) return [];
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.registryPath, 'utf8'));
      if (Array.isArray(parsed)) return parsed as WorktreeLaneRecord[];
    } catch {}
    return [];
  }

  private writeUnlocked(records: readonly WorktreeLaneRecord[]): void {
    fs.mkdirSync(path.dirname(this.registryPath), { recursive: true });
    const tmp = `${this.registryPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.registryPath);
  }

  list(): WorktreeLaneRecord[] {
    const release = acquireExclusiveLock(this.lockPath);
    try {
      return this.readUnlocked();
    } finally {
      release();
    }
  }

  get(id: string): WorktreeLaneRecord | null {
    return this.list().find((l) => l.id === id) ?? null;
  }

  upsert(record: WorktreeLaneRecord): void {
    const release = acquireExclusiveLock(this.lockPath);
    try {
      const existing = this.readUnlocked().filter((l) => l.id !== record.id);
      this.writeUnlocked([...existing, record]);
    } finally {
      release();
    }
  }

  remove(id: string): WorktreeLaneRecord | null {
    const release = acquireExclusiveLock(this.lockPath);
    try {
      const all = this.readUnlocked();
      const found = all.find((l) => l.id === id) ?? null;
      if (!found) return null;
      this.writeUnlocked(all.filter((l) => l.id !== id));
      return found;
    } finally {
      release();
    }
  }
}

const FLEET_SKIP_DIRS = new Set<string>([
  'node_modules',
  '.git',
  '.gemini',
  'target',
  'dist',
  'build',
  '.next',
  '.venv',
  'venv',
  '__pycache__',
]);

/**
 * Scan non-excluded Git repositories under `rootDir` (up to `maxDepth`) and summarize
 * their Control Tower clearances, active waiters, NOTAMs, and sequence numbers.
 */
export function scanTowerFleet(
  rootDir: string,
  options: {
    readonly pruneExpired?: boolean | undefined;
    readonly maxDepth?: number | undefined;
    readonly remote?: string | null | undefined;
    readonly forceLocal?: boolean | undefined;
  } = {}
): TowerFleetEntry[] {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot)) return [];
  const maxDepth = Math.max(0, options.maxDepth ?? 2);
  const repos: string[] = [];
  const seen = new Set<string>();

  const walk = (dir: string, depth: number): void => {
    let realDir = dir;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (seen.has(realDir)) return;
    seen.add(realDir);

    if (checkExcludedRepoPath(dir).excluded) return;

    const dotGit = path.join(dir, '.git');
    if (fs.existsSync(dotGit)) {
      repos.push(path.resolve(dir));
      return;
    }
    if (depth >= maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('.') || FLEET_SKIP_DIRS.has(ent.name)) continue;
      walk(path.join(dir, ent.name), depth + 1);
    }
  };

  walk(absRoot, 0);
  repos.sort();

  const nowMs = Date.now();
  const results: TowerFleetEntry[] = [];
  for (const repo of repos) {
    const resolved = resolveEffectiveTowerRemote(repo, {
      cliRemote: options.remote,
      forceLocal: options.forceLocal,
    });
    if (resolved.remote) {
      const remoteStore = new GitRemoteCasTowerStore(repo, { remote: resolved.remote });
      try {
        const state = options.pruneExpired ? new ControlTower(repo, remoteStore).getStatus() : remoteStore.readState();
        const activeClearances = state.clearances.filter(
          (c) => c.expiresAtMs > nowMs && !isDeadOnCurrentHost(c.ownerPid, c.ownerHost, true)
        );
        const activeWaiters = (state.waiters ?? []).filter(
          (w) => w.expiresAtMs > nowMs && !isDeadOnCurrentHost(w.pid, w.host, true)
        );
        const freezeCount = state.notams.filter((n) => n.kind === 'FREEZE').length;
        const hasState = state.seq > 0 || activeClearances.length > 0 || state.notams.length > 0 || activeWaiters.length > 0;
        results.push({
          repoRoot: resolveCanonicalRepoRoot(repo),
          hasTowerState: hasState,
          towerMode: 'remote',
          remote: resolved.remote,
          remoteError: null,
          clearances: activeClearances,
          waiters: activeWaiters,
          notams: state.notams,
          freezeCount,
          seq: state.seq,
          updatedAt: hasState ? state.updatedAt : null,
        });
      } catch (err) {
        results.push({
          repoRoot: resolveCanonicalRepoRoot(repo),
          hasTowerState: false,
          towerMode: 'remote',
          remote: resolved.remote,
          remoteError: err instanceof Error ? err.message : String(err),
          clearances: [],
          waiters: [],
          notams: [],
          freezeCount: 0,
          seq: 0,
          updatedAt: null,
        });
      }
      continue;
    }

    const store = new GitNativeTowerStore(repo);
    const hasTowerState = fs.existsSync(store.statePath);
    if (!hasTowerState) {
      results.push({
        repoRoot: resolveCanonicalRepoRoot(repo),
        hasTowerState: false,
        towerMode: 'local',
        remote: null,
        remoteError: null,
        clearances: [],
        waiters: [],
        notams: [],
        freezeCount: 0,
        seq: 0,
        updatedAt: null,
      });
      continue;
    }
    const state = options.pruneExpired ? new ControlTower(repo, store).getStatus() : store.readState();
    const activeClearances = state.clearances.filter(
      (c) => c.expiresAtMs > nowMs && !isDeadOnCurrentHost(c.ownerPid, c.ownerHost, false)
    );
    const activeWaiters = (state.waiters ?? []).filter(
      (w) => w.expiresAtMs > nowMs && !isDeadOnCurrentHost(w.pid, w.host, false)
    );
    const freezeCount = state.notams.filter((n) => n.kind === 'FREEZE').length;
    results.push({
      repoRoot: state.repoRoot,
      hasTowerState: true,
      towerMode: 'local',
      remote: null,
      remoteError: null,
      clearances: activeClearances,
      waiters: activeWaiters,
      notams: state.notams,
      freezeCount,
      seq: state.seq,
      updatedAt: state.updatedAt,
    });
  }
  return results;
}

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FbwError } from './errors.ts';
import { isEmptyOrDotPath, isUnsafeRepoPath, matchGlob, normalizePosix } from './globs.ts';
import type { classifyFilesToZones as ClassifyFilesToZonesFn, groundMapToRepo as GroundMapToRepoFn } from './map.ts';
import type { verifyProofHash as VerifyProofHashFn } from './prover.ts';
import { git } from './sandbox.ts';
import {
  acquireExclusiveLock,
  buildGitSshMuxEnv,
  checkExcludedRepoPath,
  GitNativeTowerStore,
  GitRemoteCasTowerStore,
  resolveGitCommonDir,
  validateGitRemoteName,
} from './tower.ts';
import type {
  AttestCommitOptions,
  AttestCommitResult,
  BlastTier,
  CommitVerifyCheck,
  CommitVerifyResult,
  CompiledMap,
  FbwGateDefinition,
  FbwGatesConfig,
  GitHookRunResult,
  GitHooksInstallOptions,
  GitHooksInstallResult,
  GitHooksStatusResult,
  GitProofNotePayload,
  GitProofTrailerRecord,
  GitReceiptGateResult,
  GitReceiptNotePayload,
  GitReceiptSignature,
  NotesSyncResult,
  VerifyRangeResult,
} from './types.ts';

export { checkExcludedRepoPath };

const lazyRequire = createRequire(import.meta.url);
let cachedGroundMapToRepo: typeof GroundMapToRepoFn | null = null;
let cachedClassifyFilesToZones: typeof ClassifyFilesToZonesFn | null = null;
let cachedVerifyProofHash: typeof VerifyProofHashFn | null = null;

function lazyGroundMapToRepo(...args: Parameters<typeof GroundMapToRepoFn>): ReturnType<typeof GroundMapToRepoFn> {
  if (!cachedGroundMapToRepo) {
    const mod = lazyRequire('./map.ts') as { readonly groundMapToRepo: typeof GroundMapToRepoFn };
    cachedGroundMapToRepo = mod.groundMapToRepo;
  }
  return cachedGroundMapToRepo(...args);
}

function lazyClassifyFilesToZones(...args: Parameters<typeof ClassifyFilesToZonesFn>): ReturnType<typeof ClassifyFilesToZonesFn> {
  if (!cachedClassifyFilesToZones) {
    const mod = lazyRequire('./map.ts') as { readonly classifyFilesToZones: typeof ClassifyFilesToZonesFn };
    cachedClassifyFilesToZones = mod.classifyFilesToZones;
  }
  return cachedClassifyFilesToZones(...args);
}

function lazyVerifyProofHash(...args: Parameters<typeof VerifyProofHashFn>): ReturnType<typeof VerifyProofHashFn> {
  if (!cachedVerifyProofHash) {
    const mod = lazyRequire('./prover.ts') as { readonly verifyProofHash: typeof VerifyProofHashFn };
    cachedVerifyProofHash = mod.verifyProofHash;
  }
  return cachedVerifyProofHash(...args);
}

export const FBW_NOTES_REF = 'refs/notes/fbw';
export const FBW_SSHSIG_NAMESPACE = 'fbw-receipt-v1';
export const DEFAULT_GATES_CONFIG_PATH = '.fly/gates.json';
export const DEFAULT_ALLOWED_SIGNERS_PATH = '.fly/allowed_signers';
const LEGACY_GATES_CONFIG_PATH = '.fbw/gates.json';
const LEGACY_ALLOWED_SIGNERS_PATH = '.fbw/allowed_signers';
const HOOK_START_MARKER = '# >>> git-fly managed hook >>>';
const HOOK_END_MARKER = '# <<< git-fly managed hook <<<';
const ATTR_START_MARKER = '# >>> git-fly managed attributes >>>';
const ATTR_END_MARKER = '# <<< git-fly managed attributes <<<';

const SAFE_FBW_DIR_RE = /^[A-Za-z0-9._/-]+$/;
const FULL_SHA256_RE = /^[0-9a-f]{64}$/i;
const TRAILER_HASH_RE = /^[0-9a-f]{12,64}$/i;
const TRAILER_LINE_RE = /^[A-Za-z0-9-]+:\s*\S/;

const DEFAULT_LOC_IGNORE_GLOBS: readonly string[] = [
  '**/*.lock',
  '**/pnpm-lock.yaml',
  '**/package-lock.json',
  '**/yarn.lock',
  '**/Cargo.lock',
  '**/dist/**',
  '**/build/**',
  '**/*.min.js',
  '**/*.min.css',
  '**/*.map',
  '**/benchmarks/**/results*.json',
  '**/benchmarks/**/submissions*/**',
  '.fly/**',
  'fbw/**',
];

function getLocIgnoredStagedFiles(repoRoot: string, stagedFiles: readonly string[]): Set<string> {
  const ignored = new Set<string>();
  const toCheckAttr: string[] = [];
  for (const fp of stagedFiles) {
    const norm = normalizePosix(fp);
    if (DEFAULT_LOC_IGNORE_GLOBS.some((g) => matchGlob(g, norm))) {
      ignored.add(norm);
    } else {
      toCheckAttr.push(norm);
    }
  }
  if (toCheckAttr.length > 0) {
    try {
      const raw = execFileSync(
        'git',
        ['check-attr', '-z', 'linguist-generated', 'fbw-ignore-loc', '--', ...toCheckAttr],
        { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const tokens = raw.split('\0');
      for (let i = 0; i + 2 < tokens.length; i += 3) {
        const fp = tokens[i];
        const attr = tokens[i + 1];
        const val = tokens[i + 2];
        if (fp && (attr === 'linguist-generated' || attr === 'fbw-ignore-loc') && (val === 'set' || val === 'true')) {
          ignored.add(normalizePosix(fp));
        }
      }
    } catch {
      // Fallback gracefully if check-attr fails
    }
  }
  return ignored;
}
const TRAILERS_ONLY_LINE_RE = /^[A-Za-z0-9-]+:\s*/;
const STRICT_SINGLE_PARA_TRAILER_RE = /^[A-Z][A-Za-z0-9-]*:\s*\S/;
const CORE_PROOF_THEOREMS = [
  'T1_TERMINATION',
  'T2_WORST_CASE_BUDGET',
  'T3_NO_UNVERIFIED_LANDING',
  'T4_DESTINATION_COVERAGE',
  'T5_AIRSPACE_AND_DEPENDENCY_SAFETY',
  'T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE',
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isBlastTier(v: string): v is BlastTier {
  return (
    v === 'T0-none' ||
    v === 'T0-docs' ||
    v === 'T1-internal-narrow' ||
    v === 'T2-internal-broad' ||
    v === 'T3-contract-security'
  );
}

export const DEFAULT_FBW_DIR = '.fly';
export const LEGACY_FBW_DIR = 'fbw';

/** Validate a repository-relative `fbwDir` against path traversal and shell injection. */
export function validateSafeFbwDir(rawDir: string): string {
  const trimmed = rawDir.trim();
  if (
    !trimmed ||
    trimmed.includes('\\') ||
    trimmed.startsWith('-') ||
    isEmptyOrDotPath(trimmed) ||
    isUnsafeRepoPath(trimmed) ||
    !SAFE_FBW_DIR_RE.test(trimmed)
  ) {
    throw new FbwError(
      'E_CLI',
      `Invalid fbwDir "${rawDir}": must be a safe repository-relative directory matching [A-Za-z0-9._/-]+`
    );
  }
  const norm = normalizePosix(trimmed);
  if (
    !norm ||
    norm === '.git' ||
    norm.startsWith('.git/') ||
    norm.startsWith('-') ||
    isEmptyOrDotPath(norm) ||
    isUnsafeRepoPath(norm) ||
    !SAFE_FBW_DIR_RE.test(norm)
  ) {
    throw new FbwError(
      'E_CLI',
      `Invalid fbwDir "${rawDir}": must be a safe repository-relative directory matching [A-Za-z0-9._/-]+`
    );
  }
  return norm;
}

/**
 * Resolve the active Fly-by-Wire config directory for a repository.
 * - If `explicitDir` is provided, validates and returns it verbatim.
 * - Otherwise prefers `.fly`, falling back to legacy `fbw` when `.fly` is absent
 *   and `fbw/repo.map.fbw` or `fbw/repo.envelope.fbw` exists.
 * - Defaults to `.fly` for fresh repositories.
 */
export function resolveEffectiveFbwDir(repoRoot: string, explicitDir?: string | null): string {
  if (explicitDir !== undefined && explicitDir !== null && explicitDir.trim().length > 0) {
    return validateSafeFbwDir(explicitDir);
  }
  const absRoot = path.resolve(repoRoot);
  if (
    fs.existsSync(path.join(absRoot, DEFAULT_FBW_DIR, 'repo.map.fbw')) ||
    fs.existsSync(path.join(absRoot, DEFAULT_FBW_DIR, 'repo.envelope.fbw'))
  ) {
    return DEFAULT_FBW_DIR;
  }
  if (
    fs.existsSync(path.join(absRoot, LEGACY_FBW_DIR, 'repo.map.fbw')) ||
    fs.existsSync(path.join(absRoot, LEGACY_FBW_DIR, 'repo.envelope.fbw'))
  ) {
    return LEGACY_FBW_DIR;
  }
  return DEFAULT_FBW_DIR;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function validateGitRev(rawRev: string, allowRange: boolean): string {
  const rev = rawRev.trim();
  if (!rev || rev.startsWith('-') || /[\x00-\x20\x7f]/.test(rev)) {
    throw new FbwError('E_CLI', `Invalid Git revision "${rawRev}": must not be empty, start with "-", or contain whitespace`);
  }
  if (rev.includes('..')) {
    if (!allowRange) {
      throw new FbwError('E_CLI', `Invalid single Git revision "${rawRev}": range operator ".." is not allowed here`);
    }
    const sep = rev.includes('...') ? '...' : '..';
    const parts = rev.split(sep);
    if (parts.length !== 2) {
      throw new FbwError('E_CLI', `Invalid Git revision range "${rawRev}"`);
    }
    for (const part of parts) {
      if (part.startsWith('-') || part.includes('..')) {
        throw new FbwError('E_CLI', `Invalid Git revision range "${rawRev}"`);
      }
    }
  }
  return rev;
}

function hashesMatch(trailerVal: string | null | undefined, noteVal: string | null): boolean {
  const tVal = trailerVal ?? undefined;
  if (tVal === undefined && noteVal === null) return true;
  if (tVal === undefined || noteVal === null) return false;
  if (!TRAILER_HASH_RE.test(tVal) || !FULL_SHA256_RE.test(noteVal)) return false;
  return noteVal.toLowerCase().startsWith(tVal.toLowerCase());
}

/** Format standard RFC-822 Git commit trailers for proof-carrying commits. */
export function formatFbwTrailers(record: GitProofTrailerRecord): string {
  const lines: string[] = [`FBW-Flight: ${record.flight}`];
  if (record.lane) lines.push(`FBW-Lane: ${record.lane}`);
  lines.push(`FBW-IR-Hash: ${record.irHash}`);
  if (record.proofHash) lines.push(`FBW-Proof-Hash: ${record.proofHash}`);
  if (record.mapHash) lines.push(`FBW-Map-Hash: ${record.mapHash}`);
  if (record.theorems) lines.push(`FBW-Theorems: ${record.theorems}`);
  if (record.vote) lines.push(`FBW-Vote: ${record.vote}`);
  if (record.blastTier) lines.push(`FBW-Blast-Tier: ${record.blastTier}`);
  if (record.override) lines.push(`FBW-Override: ${record.override}`);
  return lines.join('\n');
}

/** Format lightweight RFC-822 trailers for zero-DSL `tower land` / `lane land` receipts. */
export function formatReceiptTrailers(record: {
  readonly clearanceId?: string | null | undefined;
  readonly mapHash?: string | null | undefined;
  readonly auditHash?: string | null | undefined;
}): string {
  const lines: string[] = [];
  if (record.clearanceId) lines.push(`FBW-Clearance: ${record.clearanceId}`);
  if (record.mapHash) lines.push(`FBW-Map-Hash: ${record.mapHash}`);
  if (record.auditHash) lines.push(`FBW-Audit-Hash: ${record.auditHash}`);
  return lines.join('\n');
}

/** Parse `FBW-*` commit trailers strictly from the trailing RFC-822 trailer block. */
export function parseFbwTrailers(
  commitMessage: string,
  opts: { readonly trailersOnly?: boolean } = {}
): Partial<GitProofTrailerRecord> {
  const out: {
    flight?: string;
    lane?: string;
    irHash?: string;
    proofHash?: string;
    mapHash?: string;
    theorems?: string;
    vote?: string;
    blastTier?: BlastTier;
    override?: string;
    clearance?: string;
    auditHash?: string;
  } = {};
  const trimmed = commitMessage.trim();
  if (!trimmed) return out;
  let trailerLines: string[];
  if (opts.trailersOnly) {
    trailerLines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    if (trailerLines.length === 0 || !trailerLines.every((line) => TRAILERS_ONLY_LINE_RE.test(line))) {
      return out;
    }
  } else {
    const paragraphs = trimmed
      .split(/\r?\n[ \t]*\r?\n/)
      .map((p) => p.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0))
      .filter((lines) => lines.length > 0);
    const lastParagraph = paragraphs.at(-1);
    if (!lastParagraph || lastParagraph.length === 0) return out;
    // Require every line in the final paragraph to be a valid RFC-822 trailer (prevents body prose spoofing)
    const linePattern = paragraphs.length === 1 ? STRICT_SINGLE_PARA_TRAILER_RE : TRAILER_LINE_RE;
    if (!lastParagraph.every((line) => linePattern.test(line))) {
      return out;
    }
    trailerLines = lastParagraph;
  }
  for (const rawLine of trailerLines) {
    const m = rawLine.match(/^(FBW-[A-Za-z-]+):\s*(.+?)\s*$/i);
    if (!m?.[1] || !m[2]) continue;
    const key = m[1].toLowerCase();
    const val = m[2];
    if (key === 'fbw-flight') out.flight = val;
    else if (key === 'fbw-lane') out.lane = val;
    else if (key === 'fbw-ir-hash') out.irHash = val;
    else if (key === 'fbw-proof-hash') out.proofHash = val;
    else if (key === 'fbw-map-hash') out.mapHash = val;
    else if (key === 'fbw-theorems') out.theorems = val;
    else if (key === 'fbw-vote') out.vote = val;
    else if (key === 'fbw-blast-tier' && isBlastTier(val)) out.blastTier = val;
    else if (key === 'fbw-override') out.override = val;
    else if (key === 'fbw-clearance') out.clearance = val;
    else if (key === 'fbw-audit-hash') out.auditHash = val;
  }
  return out;
}

/**
 * Fetch remote `refs/notes/fbw` and union-merge it into local `refs/notes/fbw` using `cat_sort_uniq`.
 * Safe when the remote ref does not exist yet (no-op) and serialized locally via `notes.lock`.
 */
export function fetchNotesFromRemote(repoRoot: string, remote: string): NotesSyncResult {
  const absRoot = path.resolve(repoRoot);
  const safeRemote = validateGitRemoteName(remote);
  const notesLockPath = path.join(resolveGitCommonDir(absRoot), 'fbw-tower', 'notes.lock');
  const release = acquireExclusiveLock(notesLockPath, 15_000);
  const tmpRef = `refs/fbw/remote-notes/${Date.now()}-${process.pid}`;
  const gitEnv: NodeJS.ProcessEnv = buildGitSshMuxEnv({
    ...process.env,
    GIT_AUTHOR_NAME: process.env['GIT_AUTHOR_NAME'] ?? 'git-fly',
    GIT_AUTHOR_EMAIL: process.env['GIT_AUTHOR_EMAIL'] ?? 'git-fly@fly-by-wire.local',
    GIT_COMMITTER_NAME: process.env['GIT_COMMITTER_NAME'] ?? 'git-fly',
    GIT_COMMITTER_EMAIL: process.env['GIT_COMMITTER_EMAIL'] ?? 'git-fly@fly-by-wire.local',
  });
  try {
    try {
      execFileSync('git', ['fetch', '--no-tags', '--quiet', safeRemote, `+${FBW_NOTES_REF}:${tmpRef}`], {
        cwd: absRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: gitEnv,
      });
    } catch (err) {
      const e = err as { stderr?: Buffer | string; message?: string };
      const stderr = String(e.stderr ?? e.message ?? '').trim();
      if (/couldn't find remote ref|no matching remote head|remote ref does not exist/i.test(stderr)) {
        return { ok: true, remote: safeRemote, fetched: false, merged: false, pushed: false };
      }
      return { ok: false, remote: safeRemote, fetched: false, merged: false, pushed: false, error: stderr };
    }

    let remoteOid = '';
    try {
      remoteOid = git(['rev-parse', '--verify', tmpRef], absRoot);
    } catch {
      return { ok: true, remote: safeRemote, fetched: false, merged: false, pushed: false };
    }

    let localOid = '';
    try {
      localOid = git(['rev-parse', '--verify', FBW_NOTES_REF], absRoot);
    } catch {
      localOid = '';
    }

    let merged = false;
    if (!localOid) {
      git(['update-ref', FBW_NOTES_REF, remoteOid], absRoot);
    } else if (localOid !== remoteOid) {
      execFileSync('git', ['notes', `--ref=${FBW_NOTES_REF}`, 'merge', '-s', 'cat_sort_uniq', tmpRef], {
        cwd: absRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: gitEnv,
      });
      merged = true;
    }

    return { ok: true, remote: safeRemote, fetched: true, merged, pushed: false };
  } catch (err) {
    const e = err as { stderr?: Buffer | string; message?: string };
    return {
      ok: false,
      remote: safeRemote,
      fetched: false,
      merged: false,
      pushed: false,
      error: String(e.stderr ?? e.message ?? '').trim(),
    };
  } finally {
    try {
      execFileSync('git', ['update-ref', '-d', tmpRef], { cwd: absRoot, stdio: ['ignore', 'ignore', 'ignore'] });
    } catch {}
    release();
  }
}

/**
 * Synchronize local `refs/notes/fbw` with a remote repository:
 * fetches + union-merges remote notes first, then pushes `refs/notes/fbw` (retrying on concurrent push races).
 */
export function syncNotesWithRemote(repoRoot: string, remote: string, maxRetries = 3): NotesSyncResult {
  const absRoot = path.resolve(repoRoot);
  const safeRemote = validateGitRemoteName(remote);
  let lastError = '';
  let everFetched = false;
  let everMerged = false;

  for (let attempt = 1; attempt <= Math.max(1, maxRetries); attempt += 1) {
    const fetchRes = fetchNotesFromRemote(absRoot, safeRemote);
    if (!fetchRes.ok) {
      return fetchRes;
    }
    if (fetchRes.fetched) everFetched = true;
    if (fetchRes.merged) everMerged = true;

    let hasLocalNotes = false;
    try {
      git(['rev-parse', '--verify', FBW_NOTES_REF], absRoot);
      hasLocalNotes = true;
    } catch {
      hasLocalNotes = false;
    }
    if (!hasLocalNotes) {
      return { ok: true, remote: safeRemote, fetched: everFetched, merged: everMerged, pushed: false };
    }

    try {
      execFileSync('git', ['push', '--no-verify', '--quiet', safeRemote, `${FBW_NOTES_REF}:${FBW_NOTES_REF}`], {
        cwd: absRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildGitSshMuxEnv(),
      });
      return { ok: true, remote: safeRemote, fetched: everFetched, merged: everMerged, pushed: true };
    } catch (err) {
      const e = err as { stderr?: Buffer | string; message?: string };
      lastError = String(e.stderr ?? e.message ?? '').trim();
    }
  }

  return {
    ok: false,
    remote: safeRemote,
    fetched: everFetched,
    merged: everMerged,
    pushed: false,
    error: lastError || `Failed pushing ${FBW_NOTES_REF} to ${safeRemote}`,
  };
}

/** Compute deterministic SHA-256 hex digest of a normalized gate command. */
export function computeCmdSha256(cmd: string): string {
  return crypto.createHash('sha256').update(cmd.trim()).digest('hex');
}

function canonicalSortValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalSortValue);
  if (isRecord(val)) {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(val).sort()) {
      const v = val[k];
      if (v !== undefined) sorted[k] = canonicalSortValue(v);
    }
    return sorted;
  }
  return val;
}

/** Deterministic canonical JSON payload for OpenSSH signing (strips `signature`, sorts keys recursively). */
export function canonicalizeReceiptForSigning(payload: GitReceiptNotePayload): string {
  const clone: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'signature' || v === undefined) continue;
    clone[k] = v;
  }
  return `${JSON.stringify(canonicalSortValue(clone))}\n`;
}

function expandHomePath(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function resolveSigningKeyPath(repoRoot: string, explicitKey?: string | null): string {
  const candidates: string[] = [];
  if (explicitKey?.trim()) candidates.push(explicitKey.trim());
  if (process.env['FBW_SIGN_KEY']?.trim()) candidates.push(process.env['FBW_SIGN_KEY'].trim());
  try {
    const gitKey = execFileSync('git', ['config', '--get', 'user.signingkey'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (gitKey && !gitKey.startsWith('key::')) candidates.push(gitKey);
  } catch {}
  candidates.push('~/.ssh/id_ed25519');
  for (const raw of candidates) {
    const expanded = path.resolve(repoRoot, expandHomePath(raw));
    if (fs.existsSync(expanded)) return expanded;
  }
  throw new FbwError(
    'E_CLI',
    'No SSH signing key found (pass --sign-key <path>, set FBW_SIGN_KEY, or configure git user.signingkey)'
  );
}

function resolveSigningPrincipal(repoRoot: string, explicitPrincipal?: string | null): string {
  if (explicitPrincipal?.trim()) return explicitPrincipal.trim();
  if (process.env['FBW_SIGN_PRINCIPAL']?.trim()) return process.env['FBW_SIGN_PRINCIPAL'].trim();
  try {
    const email = execFileSync('git', ['config', '--get', 'user.email'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (email) return email;
  } catch {}
  try {
    return `${os.userInfo().username}@${os.hostname()}`;
  } catch {
    return `user@${os.hostname()}`;
  }
}

/** Sign a `fbw-receipt/v1` payload using native OpenSSH (`ssh-keygen -Y sign`, namespace `fbw-receipt-v1`). */
export function signReceiptPayload(
  payload: GitReceiptNotePayload,
  options: { readonly repoRoot?: string | undefined; readonly signKey?: string | null | undefined; readonly principal?: string | null | undefined } = {}
): GitReceiptNotePayload {
  const absRoot = path.resolve(options.repoRoot ?? process.cwd());
  const keyPath = resolveSigningKeyPath(absRoot, options.signKey);
  const principal = resolveSigningPrincipal(absRoot, options.principal);
  const basePayload: GitReceiptNotePayload = {
    ...payload,
    signer: principal,
    signature: undefined,
  };
  const canonical = canonicalizeReceiptForSigning(basePayload);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-sign-'));
  const payloadFile = path.join(tmpDir, 'receipt.json');
  try {
    fs.writeFileSync(payloadFile, canonical, 'utf8');
    execFileSync('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', FBW_SSHSIG_NAMESPACE, payloadFile], {
      cwd: absRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const sigText = fs.readFileSync(`${payloadFile}.sig`, 'utf8').trim();
    const signature: GitReceiptSignature = {
      format: 'ssh-sshsig/v1',
      namespace: FBW_SSHSIG_NAMESPACE,
      principal,
      sig: sigText,
    };
    return {
      ...basePayload,
      signature,
    };
  } catch (err) {
    const e = err as { stderr?: Buffer | string; message?: string };
    throw new FbwError('E_CLI', `OpenSSH signing failed with key "${keyPath}": ${String(e.stderr ?? e.message ?? '').trim()}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Verify an OpenSSH `ssh-sshsig/v1` signature on a `fbw-receipt/v1` payload against an `allowed_signers` file. */
export function verifyReceiptSignature(
  payload: GitReceiptNotePayload,
  allowedSignersPath: string
): { readonly ok: boolean; readonly principal: string | null; readonly error?: string | undefined } {
  const sig = payload.signature;
  if (!sig || sig.format !== 'ssh-sshsig/v1' || sig.namespace !== FBW_SSHSIG_NAMESPACE || !sig.principal?.trim() || !sig.sig?.trim()) {
    return { ok: false, principal: null, error: 'Missing or malformed ssh-sshsig/v1 signature on receipt' };
  }
  const principal = sig.principal.trim();
  if (payload.signer && payload.signer.trim() !== principal) {
    return {
      ok: false,
      principal,
      error: `Receipt signer "${payload.signer.trim()}" does not match signature principal "${principal}"`,
    };
  }
  const absSigners = path.resolve(allowedSignersPath);
  if (!fs.existsSync(absSigners)) {
    return { ok: false, principal, error: `allowed_signers file not found at ${absSigners}` };
  }
  const canonical = canonicalizeReceiptForSigning(payload);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-verify-sig-'));
  const sigFile = path.join(tmpDir, 'receipt.sig');
  try {
    fs.writeFileSync(sigFile, `${sig.sig.trim()}\n`, 'utf8');
    execFileSync(
      'ssh-keygen',
      ['-Y', 'verify', '-f', absSigners, '-I', principal, '-n', FBW_SSHSIG_NAMESPACE, '-s', sigFile],
      {
        input: canonical,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    return { ok: true, principal };
  } catch (err) {
    const e = err as { stderr?: Buffer | string; message?: string };
    return {
      ok: false,
      principal,
      error: `SSH signature verification failed for "${principal}": ${String(e.stderr ?? e.message ?? '').trim()}`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Load and structurally validate a `.fly/gates.json` (`fbw-gates/v1`) policy file (with legacy `.fbw/gates.json` fallback). */
export function loadGatesConfig(repoRoot: string, configPath?: string | null): FbwGatesConfig | null {
  const absRoot = path.resolve(repoRoot);
  const explicit = Boolean(configPath && configPath.trim().length > 0);
  let absPath = path.resolve(absRoot, explicit ? configPath!.trim() : DEFAULT_GATES_CONFIG_PATH);
  if (!fs.existsSync(absPath)) {
    if (explicit) {
      throw new FbwError('E_CLI', `Gates config file not found: ${absPath}`);
    }
    const legacyPath = path.resolve(absRoot, LEGACY_GATES_CONFIG_PATH);
    if (!fs.existsSync(legacyPath)) {
      return null;
    }
    absPath = legacyPath;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  } catch (err) {
    throw new FbwError('E_SYNTAX', `Invalid JSON in gates config ${absPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(parsed) || parsed['schema'] !== 'fbw-gates/v1' || !Array.isArray(parsed['gates'])) {
    throw new FbwError('E_SYNTAX', `Invalid fbw-gates/v1 schema in ${absPath}`);
  }
  const seenIds = new Set<string>();
  const gates: FbwGateDefinition[] = [];
  for (const raw of parsed['gates']) {
    if (!isRecord(raw) || typeof raw['id'] !== 'string' || !raw['id'].trim() || typeof raw['cmd'] !== 'string' || !raw['cmd'].trim()) {
      throw new FbwError('E_SYNTAX', `Each gate in ${absPath} requires non-empty string "id" and "cmd"`);
    }
    const id = raw['id'].trim();
    if (seenIds.has(id)) {
      throw new FbwError('E_DUPLICATE_DECL', `Duplicate gate id "${id}" in ${absPath}`);
    }
    seenIds.add(id);
    const paths = raw['paths'];
    const zones = raw['zones'];
    if (paths !== undefined && (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string'))) {
      throw new FbwError('E_SYNTAX', `Gate "${id}" in ${absPath} has invalid "paths" (expected string[])`);
    }
    if (zones !== undefined && (!Array.isArray(zones) || !zones.every((z) => typeof z === 'string'))) {
      throw new FbwError('E_SYNTAX', `Gate "${id}" in ${absPath} has invalid "zones" (expected string[])`);
    }
    gates.push({
      id,
      cmd: raw['cmd'].trim(),
      ...(paths !== undefined ? { paths } : {}),
      ...(zones !== undefined ? { zones } : {}),
      ...(typeof raw['downstream'] === 'boolean' ? { downstream: raw['downstream'] } : {}),
      ...(typeof raw['optional'] === 'boolean' ? { optional: raw['optional'] } : {}),
      ...(typeof raw['envTag'] === 'string' ? { envTag: raw['envTag'] } : {}),
    });
  }
  return {
    schema: 'fbw-gates/v1',
    ...(typeof parsed['signers'] === 'string' && parsed['signers'].trim() ? { signers: parsed['signers'].trim() } : {}),
    ...(typeof parsed['map'] === 'string' && parsed['map'].trim() ? { map: parsed['map'].trim() } : {}),
    ...(typeof parsed['requireSigned'] === 'boolean' ? { requireSigned: parsed['requireSigned'] } : {}),
    gates,
  };
}

/**
 * Select gates from a `fbw-gates/v1` config matching `changedFiles` via `paths` globs
 * and/or grounded `zones` (expanding `compiledMap.downstream` causally when `downstream !== false`).
 */
export function selectMatchingGates(
  config: FbwGatesConfig,
  changedFiles: readonly string[],
  compiledMap: CompiledMap | null = null,
  options: { readonly allGates?: boolean | undefined } = {}
): FbwGateDefinition[] {
  if (options.allGates) return [...config.gates];
  const needsZones = config.gates.some((g) => g.zones && g.zones.length > 0);
  let directZones: Set<string> | null = null;
  let expandedZones: Set<string> | null = null;
  if (needsZones && compiledMap) {
    const classified = lazyClassifyFilesToZones(compiledMap, changedFiles);
    directZones = new Set(classified.zones);
    expandedZones = new Set(classified.zones);
    for (const z of classified.zones) {
      for (const ds of compiledMap.downstream[z] ?? []) {
        expandedZones.add(ds);
      }
    }
  }
  const selected: FbwGateDefinition[] = [];
  for (const g of config.gates) {
    const hasPaths = Boolean(g.paths && g.paths.length > 0);
    const hasZones = Boolean(g.zones && g.zones.length > 0);
    if (!hasPaths && !hasZones) {
      selected.push(g);
      continue;
    }
    let matched = false;
    if (hasPaths && g.paths) {
      if (changedFiles.some((fp) => g.paths!.some((pat) => matchGlob(pat, fp)))) {
        matched = true;
      }
    }
    if (!matched && hasZones && g.zones) {
      if (!compiledMap || !directZones || !expandedZones) {
        // Conservative fail-closed: if map is unavailable, never silently skip a zone-scoped gate
        matched = true;
      } else {
        const zonePool = g.downstream === false ? directZones : expandedZones;
        if (g.zones.some((z) => zonePool.has(z))) {
          matched = true;
        }
      }
    }
    if (matched) selected.push(g);
  }
  return selected;
}

/**
 * Execute verification gates against an exact commit inside a clean detached `git worktree`
 * (eliminating dirty-tree TOCTOU), optionally sign with OpenSSH, and write `fbw-receipt/v1` to `refs/notes/fbw`.
 */
export function attestCommit(repoRoot: string, rev = 'HEAD', options: AttestCommitOptions = {}): AttestCommitResult {
  const absRoot = path.resolve(repoRoot);
  const safeRev = validateGitRev(rev, false);
  const commitSha = git(['rev-parse', '--verify', '--end-of-options', `${safeRev}^{commit}`], absRoot);
  const treeSha = git(['rev-parse', '--verify', '--end-of-options', `${commitSha}^{tree}`], absRoot);
  const { files: changedFiles } = getCommitChangedFilesAndLoc(absRoot, commitSha);

  let gatesToRun: FbwGateDefinition[];
  if (options.cmd?.trim()) {
    gatesToRun = [{ id: 'verify', cmd: options.cmd.trim(), ...(options.envTag ? { envTag: options.envTag } : {}) }];
  } else if (options.gatesConfig) {
    gatesToRun = selectMatchingGates(options.gatesConfig, changedFiles, options.compiledMap ?? null, {
      allGates: options.allGates,
    });
  } else {
    throw new FbwError('E_CLI', 'git fly attest requires either --cmd "<command>" or a .fly/gates.json config');
  }

  const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-attest-wt-'));
  const gatesRun: GitReceiptGateResult[] = [];
  let requiredFailedCode: number | null = null;
  let failedGateId: string | null = null;

  try {
    execFileSync('git', ['worktree', 'add', '--detach', '--quiet', tmpWt, commitSha], {
      cwd: absRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      FBW_WORKTREE: tmpWt,
      FBW_COMMIT_SHA: commitSha,
      FBW_TREE_SHA: treeSha,
      FBW_REPO_ROOT: absRoot,
    };

    for (const gate of gatesToRun) {
      const started = Date.now();
      let exitCode = 0;
      try {
        execFileSync('sh', ['-c', gate.cmd], {
          cwd: tmpWt,
          env: baseEnv,
          stdio: options.quiet ? 'pipe' : 'inherit',
        });
      } catch (err) {
        exitCode = (err as { status?: number } | null)?.status ?? 1;
      }
      const durationMs = Math.max(0, Date.now() - started);
      gatesRun.push({
        id: gate.id,
        cmd: gate.cmd,
        cmdSha256: computeCmdSha256(gate.cmd),
        exitCode,
        durationMs,
        ...(gate.envTag ?? options.envTag ? { envTag: gate.envTag ?? options.envTag ?? null } : {}),
      });
      if (exitCode !== 0 && !gate.optional) {
        requiredFailedCode = exitCode;
        failedGateId = gate.id;
        break;
      }
    }
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', tmpWt], { cwd: absRoot, stdio: ['ignore', 'ignore', 'ignore'] });
    } catch {}
    try {
      if (fs.existsSync(tmpWt)) fs.rmSync(tmpWt, { recursive: true, force: true });
    } catch {}
    try {
      execFileSync('git', ['worktree', 'prune'], { cwd: absRoot, stdio: ['ignore', 'ignore', 'ignore'] });
    } catch {}
  }

  const ok = requiredFailedCode === null;
  let receipt: GitReceiptNotePayload = {
    schema: 'fbw-receipt/v1',
    flight: options.flight ?? 'attest',
    clearanceId: options.clearanceId ?? null,
    commitSha,
    treeSha,
    zones: options.zones ? [...options.zones] : changedFiles,
    mapHash: options.compiledMap?.mapHash ?? null,
    verifyCmd: options.cmd?.trim() ?? (gatesRun.length === 1 ? gatesRun[0]!.cmd : gatesRun.map((g) => g.id).join(',')),
    verifyExitCode: ok ? 0 : requiredFailedCode,
    auditHash: options.auditHash ?? null,
    owner: options.owner ?? null,
    ...(options.envTag ? { envTag: options.envTag } : {}),
    gates: gatesRun,
    landedAt: new Date().toISOString(),
  };

  let signed = false;
  let signer: string | null = null;
  if (ok && options.sign) {
    receipt = signReceiptPayload(receipt, {
      repoRoot: absRoot,
      signKey: options.signKey,
      principal: options.principal,
    });
    signed = Boolean(receipt.signature);
    signer = receipt.signer ?? null;
  }

  let noteWritten = false;
  if (ok && options.writeNote !== false) {
    writeCommitReceiptNote(absRoot, commitSha, receipt);
    noteWritten = true;
  }

  return {
    ok,
    commitSha,
    treeSha,
    gatesRun,
    signed,
    signer,
    noteWritten,
    receipt,
    ...(failedGateId ? { error: `Gate "${failedGateId}" exited with code ${requiredFailedCode}` } : {}),
  };
}

/** Attach a lightweight `fbw-receipt/v1` JSON note onto `refs/notes/fbw` for zero-DSL `tower land` / `lane land` commits. */
export function writeCommitReceiptNote(repoRoot: string, commitSha: string, payload: GitReceiptNotePayload): void {
  const absRoot = path.resolve(repoRoot);
  const safeRev = validateGitRev(commitSha, false);
  const resolvedSha = git(['rev-parse', '--verify', '--end-of-options', `${safeRev}^{commit}`], absRoot);
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const notesLockPath = path.join(resolveGitCommonDir(absRoot), 'fbw-tower', 'notes.lock');
  const release = acquireExclusiveLock(notesLockPath, 15_000);
  try {
    execFileSync('git', ['notes', `--ref=${FBW_NOTES_REF}`, 'add', '-f', '-F', '-', resolvedSha], {
      cwd: absRoot,
      input: serialized,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: process.env['GIT_AUTHOR_NAME'] ?? 'git-fly',
        GIT_AUTHOR_EMAIL: process.env['GIT_AUTHOR_EMAIL'] ?? 'git-fly@fly-by-wire.local',
        GIT_COMMITTER_NAME: process.env['GIT_COMMITTER_NAME'] ?? 'git-fly',
        GIT_COMMITTER_EMAIL: process.env['GIT_COMMITTER_EMAIL'] ?? 'git-fly@fly-by-wire.local',
      },
    });
  } finally {
    release();
  }
}

/** Attach a structured `fbw-commit-proof/v1` JSON note onto `refs/notes/fbw` for `commitSha` atomically across processes. */
export function writeCommitProofNote(repoRoot: string, commitSha: string, payload: GitProofNotePayload): void {
  const absRoot = path.resolve(repoRoot);
  const safeRev = validateGitRev(commitSha, false);
  const resolvedSha = git(['rev-parse', '--verify', '--end-of-options', `${safeRev}^{commit}`], absRoot);
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const notesLockPath = path.join(resolveGitCommonDir(absRoot), 'fbw-tower', 'notes.lock');
  const release = acquireExclusiveLock(notesLockPath, 15_000);
  try {
    execFileSync('git', ['notes', `--ref=${FBW_NOTES_REF}`, 'add', '-f', '-F', '-', resolvedSha], {
      cwd: absRoot,
      input: serialized,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: process.env['GIT_AUTHOR_NAME'] ?? 'git-fly',
        GIT_AUTHOR_EMAIL: process.env['GIT_AUTHOR_EMAIL'] ?? 'git-fly@fly-by-wire.local',
        GIT_COMMITTER_NAME: process.env['GIT_COMMITTER_NAME'] ?? 'git-fly',
        GIT_COMMITTER_EMAIL: process.env['GIT_COMMITTER_EMAIL'] ?? 'git-fly@fly-by-wire.local',
      },
    });
  } finally {
    release();
  }
}

function readCommitProofNoteDetailed(
  absRoot: string,
  fullSha: string
): {
  readonly present: boolean;
  readonly note: GitProofNotePayload | null;
  readonly receipt: GitReceiptNotePayload | null;
  readonly error: string | null;
} {
  let raw = '';
  try {
    raw = execFileSync('git', ['notes', `--ref=${FBW_NOTES_REF}`, 'show', fullSha], {
      cwd: absRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return { present: false, note: null, receipt: null, error: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { present: true, note: null, receipt: null, error: `Malformed JSON in ${FBW_NOTES_REF} note` };
  }
  if (isRecord(parsed) && parsed['schema'] === 'fbw-receipt/v1') {
    if (
      typeof parsed['flight'] !== 'string' ||
      parsed['flight'].trim().length === 0 ||
      !Array.isArray(parsed['zones']) ||
      !parsed['zones'].every((x) => typeof x === 'string') ||
      !(parsed['clearanceId'] === null || typeof parsed['clearanceId'] === 'string') ||
      !(parsed['mapHash'] === null || (typeof parsed['mapHash'] === 'string' && FULL_SHA256_RE.test(parsed['mapHash']))) ||
      !(parsed['auditHash'] === null || typeof parsed['auditHash'] === 'string')
    ) {
      return { present: true, note: null, receipt: null, error: `Invalid fbw-receipt/v1 note schema in ${FBW_NOTES_REF}` };
    }
    return { present: true, note: null, receipt: parsed as unknown as GitReceiptNotePayload, error: null };
  }
  if (
    !isRecord(parsed) ||
    parsed['schema'] !== 'fbw-commit-proof/v1' ||
    typeof parsed['flight'] !== 'string' ||
    parsed['flight'].trim().length === 0 ||
    typeof parsed['irHash'] !== 'string' ||
    !FULL_SHA256_RE.test(parsed['irHash']) ||
    !(parsed['lane'] === null || typeof parsed['lane'] === 'string') ||
    !(parsed['proofHash'] === null || (typeof parsed['proofHash'] === 'string' && FULL_SHA256_RE.test(parsed['proofHash']))) ||
    !(parsed['mapHash'] === null || (typeof parsed['mapHash'] === 'string' && FULL_SHA256_RE.test(parsed['mapHash']))) ||
    !Array.isArray(parsed['laneOwns']) ||
    !parsed['laneOwns'].every((x) => typeof x === 'string') ||
    !(parsed['proof'] === undefined || parsed['proof'] === null || isRecord(parsed['proof']))
  ) {
    return { present: true, note: null, receipt: null, error: `Invalid fbw-commit-proof/v1 note schema in ${FBW_NOTES_REF}` };
  }
  return { present: true, note: parsed as unknown as GitProofNotePayload, receipt: null, error: null };
}

/** Read and structurally validate a `fbw-receipt/v1` note attached to `commitSha`. */
export function readCommitReceiptNote(repoRoot: string, commitSha: string): GitReceiptNotePayload | null {
  const absRoot = path.resolve(repoRoot);
  const safeRev = validateGitRev(commitSha, false);
  let fullSha = '';
  try {
    fullSha = git(['rev-parse', '--verify', '--end-of-options', `${safeRev}^{commit}`], absRoot);
  } catch {
    return null;
  }
  return readCommitProofNoteDetailed(absRoot, fullSha).receipt;
}

/** Read and structurally validate the `refs/notes/fbw` proof note attached to `commitSha`. */
export function readCommitProofNote(repoRoot: string, commitSha: string): GitProofNotePayload | null {
  const absRoot = path.resolve(repoRoot);
  const safeRev = validateGitRev(commitSha, false);
  let fullSha = '';
  try {
    fullSha = git(['rev-parse', '--verify', '--end-of-options', `${safeRev}^{commit}`], absRoot);
  } catch {
    return null;
  }
  return readCommitProofNoteDetailed(absRoot, fullSha).note;
}

function parseDiffNameStatusZ(raw: string): string[] {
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

function getCommitChangedFilesAndLoc(repoRoot: string, commitSha: string): { readonly files: string[]; readonly loc: number } {
  const rawNames = git(
    ['diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '--name-status', '-r', '-z', commitSha],
    repoRoot,
    { trim: false }
  );
  const files = parseDiffNameStatusZ(rawNames);
  const rawNum = git(
    ['diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '--numstat', '-r', commitSha],
    repoRoot
  );
  let loc = 0;
  if (rawNum) {
    for (const line of rawNum.split('\n')) {
      const [a, d] = line.split('\t');
      if (a && a !== '-') loc += Number(a) || 0;
      if (d && d !== '-') loc += Number(d) || 0;
    }
  }
  return { files, loc };
}

export interface VerifyCommitPolicy {
  readonly locks?: readonly string[] | undefined;
  readonly measureLoc?: number | null | undefined;
  readonly compiledMap?: CompiledMap | null | undefined;
  readonly requireProof?: boolean | undefined;
  readonly allowOverride?: boolean | undefined;
  readonly requireSigned?: boolean | undefined;
  readonly allowedSignersPath?: string | null | undefined;
  readonly gatesConfig?: FbwGatesConfig | null | undefined;
  readonly gatesConfigPath?: string | null | undefined;
  readonly requireCmd?: string | null | undefined;
  readonly matchTree?: boolean | undefined;
}

/**
 * Offline cryptographic & policy verification of a single Git commit against
 * `FBW-*` trailers, `refs/notes/fbw` proof certificate, signed attestations, gate policies, envelope locks, and LOC cap.
 */
export function verifyCommit(repoRoot: string, rev: string, policy: VerifyCommitPolicy = {}): CommitVerifyResult {
  const absRoot = path.resolve(repoRoot);
  const safeRev = validateGitRev(rev, false);
  const fullSha = git(['rev-parse', '--verify', '--end-of-options', `${safeRev}^{commit}`], absRoot);
  const commitTreeSha = git(['rev-parse', '--verify', '--end-of-options', `${fullSha}^{tree}`], absRoot);
  const shortSha = fullSha.slice(0, 12);
  const subject = git(['show', '-s', '--format=%s', fullSha], absRoot);
  const rawTrailers = git(['show', '-s', '--format=%(trailers:only,unfold)', fullSha], absRoot);
  const trailers = parseFbwTrailers(rawTrailers, { trailersOnly: true });
  const hasTrailers = Boolean(trailers.flight || trailers.irHash || trailers.proofHash);
  const noteLookup = readCommitProofNoteDetailed(absRoot, fullSha);
  const note = noteLookup.note;
  const receipt = noteLookup.receipt;
  const hasNote = note !== null || receipt !== null;
  const { files: filesChanged, loc: diffLoc } = getCommitChangedFilesAndLoc(absRoot, fullSha);

  const checks: CommitVerifyCheck[] = [];
  const errors: string[] = [];

  // 1. Proof presence check
  if (policy.requireProof) {
    if (!hasTrailers || !trailers.flight || !trailers.irHash || !trailers.proofHash) {
      const msg = `Commit ${shortSha} is missing required FBW-Flight / FBW-IR-Hash / FBW-Proof-Hash proof trailers`;
      checks.push({ name: 'proof_trailers', status: 'FAIL', detail: msg });
      errors.push(msg);
    } else {
      checks.push({ name: 'proof_trailers', status: 'PASS', detail: `flight=${trailers.flight} ir=${trailers.irHash.slice(0, 12)}` });
    }
  } else {
    checks.push({
      name: 'proof_trailers',
      status: hasTrailers || Boolean(trailers.clearance || trailers.auditHash) ? 'PASS' : 'SKIP',
      detail: hasTrailers
        ? `flight=${trailers.flight ?? 'unknown'} ir=${String(trailers.irHash ?? '').slice(0, 12)}`
        : trailers.clearance || trailers.auditHash
          ? `receipt clearance=${trailers.clearance ?? 'none'} audit=${trailers.auditHash ?? 'none'}`
          : 'No FBW-* trailers (VFR/human commit)',
    });
  }

  // 2. Trailer <-> refs/notes/fbw hash & proofHash / receipt integrity check
  if (noteLookup.present && !note && !receipt) {
    const detail = `Commit ${shortSha} has corrupt proof note: ${noteLookup.error ?? 'invalid schema'}`;
    checks.push({ name: 'proof_note_integrity', status: 'FAIL', detail });
    errors.push(detail);
  } else if (receipt && !note) {
    const mismatches: string[] = [];
    if (trailers.clearance && receipt.clearanceId !== trailers.clearance) {
      mismatches.push(`clearance trailer "${trailers.clearance}" != receipt "${receipt.clearanceId ?? ''}"`);
    }
    if (trailers.mapHash && !hashesMatch(trailers.mapHash, receipt.mapHash)) {
      mismatches.push(`mapHash trailer "${trailers.mapHash}" != receipt "${receipt.mapHash ?? ''}"`);
    }
    if (trailers.auditHash && receipt.auditHash !== trailers.auditHash) {
      mismatches.push(`auditHash trailer "${trailers.auditHash}" != receipt "${receipt.auditHash ?? ''}"`);
    }
    if (receipt.verifyExitCode !== null && receipt.verifyExitCode !== 0) {
      mismatches.push(`receipt verifyExitCode=${receipt.verifyExitCode} (expected 0)`);
    }
    if (receipt.treeSha && receipt.treeSha !== commitTreeSha) {
      mismatches.push(`receipt treeSha "${receipt.treeSha.slice(0, 12)}" != commit tree "${commitTreeSha.slice(0, 12)}"`);
    }
    if (mismatches.length > 0) {
      const detail = `Commit ${shortSha} receipt note mismatch: ${mismatches.join('; ')}`;
      checks.push({ name: 'proof_note_integrity', status: 'FAIL', detail });
      errors.push(detail);
    } else {
      checks.push({
        name: 'proof_note_integrity',
        status: 'PASS',
        detail: `refs/notes/fbw receipt verified (flight=${receipt.flight}, clearance=${receipt.clearanceId ?? 'none'}, audit=${receipt.auditHash ?? 'none'})`,
      });
    }
  } else if (hasNote && note) {
    const mismatches: string[] = [];
    if (hasTrailers) {
      if (!trailers.flight || note.flight !== trailers.flight) {
        mismatches.push(`flight trailer "${trailers.flight ?? ''}" != note "${note.flight}"`);
      }
      if ((trailers.lane ?? null) !== (note.lane ?? null)) {
        mismatches.push(`lane trailer "${trailers.lane ?? ''}" != note "${note.lane ?? ''}"`);
      }
      if (!hashesMatch(trailers.irHash, note.irHash)) {
        mismatches.push(`irHash trailer "${trailers.irHash ?? ''}" != note "${note.irHash}"`);
      }
      if (!hashesMatch(trailers.proofHash, note.proofHash)) {
        mismatches.push(`proofHash trailer "${trailers.proofHash ?? ''}" != note "${note.proofHash ?? ''}"`);
      }
      if (!hashesMatch(trailers.mapHash, note.mapHash)) {
        mismatches.push(`mapHash trailer "${trailers.mapHash ?? ''}" != note "${note.mapHash ?? ''}"`);
      }
    }

    const proofExpected = Boolean(
      policy.requireProof || trailers.proofHash !== undefined || note.proofHash !== null || note.proof !== null
    );
    if (proofExpected) {
      if (!note.proof) {
        mismatches.push('missing embedded flight-proof/v1 certificate in refs/notes/fbw');
      } else {
        if (!lazyVerifyProofHash(note.proof)) {
          mismatches.push('embedded flight-proof/v1 certificate failed cryptographic verifyProofHash()');
        }
        if (note.proof.status !== 'PROVEN') {
          mismatches.push(`embedded flight-proof/v1 status is "${note.proof.status}" (expected PROVEN)`);
        }
        if (!isRecord(note.proof.bounds)) {
          mismatches.push('embedded flight-proof/v1 is missing required bounds object');
        }
        if (
          !Array.isArray(note.proof.theorems) ||
          note.proof.theorems.length === 0 ||
          !note.proof.theorems.every((t) => isRecord(t) && typeof t['id'] === 'string' && t['status'] === 'PROVEN')
        ) {
          mismatches.push('embedded flight-proof/v1 has missing or non-PROVEN theorem(s)');
        } else {
          const provenIds = new Set<string>(note.proof.theorems.map((t) => t.id));
          const requiredIds: string[] = [...CORE_PROOF_THEOREMS];
          if (note.mapHash !== null || note.proof.mapHash !== null) {
            requiredIds.unshift('T0_MAP_GROUNDING');
          }
          const missingIds = requiredIds.filter((id) => !provenIds.has(id));
          if (missingIds.length > 0) {
            mismatches.push(`embedded flight-proof/v1 is missing required PROVEN theorem(s): [${missingIds.join(', ')}]`);
          }
        }
        if (note.proof.flight !== note.flight) {
          mismatches.push(`embedded proof flight "${note.proof.flight}" != note flight "${note.flight}"`);
        }
        if (typeof note.proof.irHash !== 'string' || !FULL_SHA256_RE.test(note.proof.irHash)) {
          mismatches.push('embedded proof irHash is missing or malformed');
        }
        if ((note.proof.mapHash ?? null) !== (note.mapHash ?? null)) {
          mismatches.push(`embedded proof mapHash "${note.proof.mapHash ?? ''}" != note mapHash "${note.mapHash ?? ''}"`);
        }
        if (note.proofHash === null || note.proof.proofHash !== note.proofHash) {
          mismatches.push('embedded proof.proofHash mismatch');
        }
      }
    }

    if (mismatches.length > 0) {
      const detail = `Commit ${shortSha} proof note mismatch: ${mismatches.join('; ')}`;
      checks.push({ name: 'proof_note_integrity', status: 'FAIL', detail });
      errors.push(detail);
    } else {
      checks.push({
        name: 'proof_note_integrity',
        status: 'PASS',
        detail: `refs/notes/fbw verified (flight=${note.flight}, proof=${note.proofHash?.slice(0, 12) ?? 'none'})`,
      });
    }

    // 2b. Ownership adherence against note.laneOwns (empty laneOwns MUST NOT bypass non-empty commits)
    if (filesChanged.length > 0 && note.laneOwns.length === 0) {
      const detail = `Commit ${shortSha} modified ${filesChanged.length} file(s) but proof note declares empty laneOwns []`;
      checks.push({ name: 'lane_ownership', status: 'FAIL', detail });
      errors.push(detail);
    } else if (note.laneOwns.length > 0) {
      const outside = filesChanged.filter((fp) => !note.laneOwns.some((g) => matchGlob(g, fp)));
      if (outside.length > 0) {
        const detail = `Commit ${shortSha} touched files outside recorded laneOwns: [${outside.join(', ')}]`;
        checks.push({ name: 'lane_ownership', status: 'FAIL', detail });
        errors.push(detail);
      } else {
        checks.push({ name: 'lane_ownership', status: 'PASS', detail: `All ${filesChanged.length} file(s) within laneOwns` });
      }
    } else {
      checks.push({ name: 'lane_ownership', status: 'PASS', detail: '0 files changed' });
    }
  } else if (policy.requireProof) {
    const msg = `Commit ${shortSha} lacks structured proof note in ${FBW_NOTES_REF}`;
    checks.push({ name: 'proof_note_integrity', status: 'FAIL', detail: msg });
    errors.push(msg);
  } else {
    checks.push({ name: 'proof_note_integrity', status: 'SKIP', detail: `No note in ${FBW_NOTES_REF}` });
  }

  // 3. Envelope lock integrity check
  const locks = policy.locks ?? [];
  if (locks.length > 0) {
    const lockedHits = filesChanged.filter((fp) => locks.some((lk) => matchGlob(lk, fp)));
    const overrideAllowed = Boolean(policy.allowOverride && trailers.override?.split(',').map((s) => s.trim()).includes('lock'));
    if (lockedHits.length > 0 && !overrideAllowed) {
      const detail = `Commit ${shortSha} modified envelope-locked file(s): [${lockedHits.join(', ')}]`;
      checks.push({ name: 'envelope_locks', status: 'FAIL', detail });
      errors.push(detail);
    } else {
      checks.push({
        name: 'envelope_locks',
        status: 'PASS',
        detail: lockedHits.length > 0 ? `Explicit FBW-Override: lock honored for ${lockedHits.length} file(s)` : `0/${locks.length} envelope locks touched`,
      });
    }
  } else {
    checks.push({ name: 'envelope_locks', status: 'SKIP', detail: 'No envelope locks configured' });
  }

  // 4. Area-Rule LOC cap check
  const measureLoc = policy.measureLoc ?? null;
  if (measureLoc !== null && measureLoc > 0 && hasTrailers) {
    if (diffLoc > measureLoc) {
      const detail = `Commit ${shortSha} diff size (${diffLoc} LOC) exceeds envelope measure <= ${measureLoc} LOC`;
      checks.push({ name: 'measure_loc', status: 'FAIL', detail });
      errors.push(detail);
    } else {
      checks.push({ name: 'measure_loc', status: 'PASS', detail: `${diffLoc} LOC <= ${measureLoc} LOC` });
    }
  } else {
    checks.push({ name: 'measure_loc', status: 'SKIP', detail: `${diffLoc} LOC` });
  }

  // 5. Cryptographic SSH signature, tree matching & .fly/gates.json attestation policy checks
  const effectiveGatesConfig =
    policy.gatesConfig !== undefined
      ? policy.gatesConfig
      : policy.gatesConfigPath !== undefined
        ? loadGatesConfig(absRoot, policy.gatesConfigPath)
        : null;
  if (policy.matchTree) {
    if (!receipt || !receipt.treeSha || receipt.treeSha !== commitTreeSha) {
      const detail = `Commit ${shortSha} receipt treeSha "${receipt?.treeSha ?? 'missing'}" does not match commit tree "${commitTreeSha}"`;
      checks.push({ name: 'attestation_tree', status: 'FAIL', detail });
      errors.push(detail);
    } else {
      checks.push({ name: 'attestation_tree', status: 'PASS', detail: `receipt treeSha matches ${commitTreeSha.slice(0, 12)}` });
    }
  }
  const effectiveRequireSigned = Boolean(policy.requireSigned || effectiveGatesConfig?.requireSigned);
  if (effectiveRequireSigned || (receipt?.signature && policy.allowedSignersPath)) {
    const explicitSigners = policy.allowedSignersPath?.trim() || effectiveGatesConfig?.signers;
    const defaultSignersAbs = path.resolve(absRoot, DEFAULT_ALLOWED_SIGNERS_PATH);
    const legacySignersAbs = path.resolve(absRoot, LEGACY_ALLOWED_SIGNERS_PATH);
    const signersFile = explicitSigners
      ? path.resolve(absRoot, explicitSigners)
      : fs.existsSync(defaultSignersAbs) || !fs.existsSync(legacySignersAbs)
        ? defaultSignersAbs
        : legacySignersAbs;
    if (!receipt) {
      const detail = `Commit ${shortSha} is missing required signed fbw-receipt/v1 note in ${FBW_NOTES_REF}`;
      checks.push({ name: 'attestation_signature', status: 'FAIL', detail });
      errors.push(detail);
    } else if (!receipt.signature) {
      const detail = `Commit ${shortSha} receipt in ${FBW_NOTES_REF} is unsigned (--require-signed)`;
      checks.push({ name: 'attestation_signature', status: 'FAIL', detail });
      errors.push(detail);
    } else if (!receipt.treeSha || receipt.treeSha !== commitTreeSha) {
      const detail = `Commit ${shortSha} signed receipt treeSha "${receipt.treeSha ?? 'missing'}" != commit tree "${commitTreeSha}"`;
      checks.push({ name: 'attestation_signature', status: 'FAIL', detail });
      errors.push(detail);
    } else if (receipt.verifyExitCode !== 0) {
      const detail = `Commit ${shortSha} signed receipt verifyExitCode=${String(receipt.verifyExitCode)} (expected 0)`;
      checks.push({ name: 'attestation_signature', status: 'FAIL', detail });
      errors.push(detail);
    } else {
      const sigRes = verifyReceiptSignature(receipt, signersFile);
      if (!sigRes.ok) {
        const detail = `Commit ${shortSha} ${sigRes.error ?? 'invalid SSH signature'}`;
        checks.push({ name: 'attestation_signature', status: 'FAIL', detail });
        errors.push(detail);
      } else {
        checks.push({
          name: 'attestation_signature',
          status: 'PASS',
          detail: `SSH signature verified (principal=${sigRes.principal}, tree=${commitTreeSha.slice(0, 12)})`,
        });
      }
    }
  }

  if (effectiveGatesConfig) {
    const requiredGates = selectMatchingGates(effectiveGatesConfig, filesChanged, policy.compiledMap ?? null).filter((g) => !g.optional);
    if (requiredGates.length === 0) {
      checks.push({ name: 'attestation_gates', status: 'PASS', detail: '0 required gates matched changed files/zones' });
    } else if (!receipt || !Array.isArray(receipt.gates)) {
      const ids = requiredGates.map((g) => g.id).join(', ');
      const detail = `Commit ${shortSha} is missing required gate results in ${FBW_NOTES_REF}: [${ids}]`;
      checks.push({ name: 'attestation_gates', status: 'FAIL', detail });
      errors.push(detail);
    } else {
      const byId = new Map(receipt.gates.map((rg) => [rg.id, rg]));
      const gateErrors: string[] = [];
      for (const reqGate of requiredGates) {
        const observed = byId.get(reqGate.id);
        const expectedHash = computeCmdSha256(reqGate.cmd);
        if (!observed) {
          gateErrors.push(`missing required gate "${reqGate.id}"`);
        } else if (observed.cmdSha256 !== expectedHash) {
          gateErrors.push(`gate "${reqGate.id}" cmdSha256 mismatch (command was modified)`);
        } else if (observed.exitCode !== 0) {
          gateErrors.push(`gate "${reqGate.id}" exited with code ${observed.exitCode}`);
        }
      }
      if (gateErrors.length > 0) {
        const detail = `Commit ${shortSha} gate policy failed: ${gateErrors.join('; ')}`;
        checks.push({ name: 'attestation_gates', status: 'FAIL', detail });
        errors.push(detail);
      } else {
        checks.push({
          name: 'attestation_gates',
          status: 'PASS',
          detail: `${requiredGates.length}/${requiredGates.length} required gate(s) verified: [${requiredGates.map((g) => g.id).join(', ')}]`,
        });
      }
    }
  }

  if (policy.requireCmd?.trim()) {
    const expectedCmd = policy.requireCmd.trim();
    const expectedHash = computeCmdSha256(expectedCmd);
    const matched =
      Boolean(receipt) &&
      receipt!.verifyExitCode === 0 &&
      (receipt!.verifyCmd?.trim() === expectedCmd ||
        Boolean(receipt!.gates?.some((g) => g.cmdSha256 === expectedHash && g.exitCode === 0)));
    if (!matched) {
      const detail = `Commit ${shortSha} receipt does not attest required command "${expectedCmd}" with exitCode=0`;
      checks.push({ name: 'attestation_cmd', status: 'FAIL', detail });
      errors.push(detail);
    } else {
      checks.push({ name: 'attestation_cmd', status: 'PASS', detail: `verified command "${expectedCmd}"` });
    }
  }

  return {
    ok: errors.length === 0,
    commit: fullSha,
    shortSha,
    subject,
    hasTrailers,
    hasNote,
    trailers,
    note,
    ...(receipt ? { receipt } : {}),
    filesChanged,
    diffLoc,
    checks,
    errors,
  };
}

/**
 * Verify a commit or revision range (`HEAD`, `<sha>`, `main..HEAD`), plus live
 * `T0_MAP_GROUNDING` when `policy.compiledMap` is provided.
 */
export function verifyCommitRange(repoRoot: string, range = 'HEAD', policy: VerifyCommitPolicy = {}): VerifyRangeResult {
  const absRoot = path.resolve(repoRoot);
  const safeRange = validateGitRev(range, true);
  let commits: string[];
  if (safeRange.includes('..')) {
    const raw = git(['rev-list', '--reverse', '--end-of-options', safeRange, '--'], absRoot);
    commits = raw ? raw.split('\n').filter(Boolean) : [];
  } else {
    commits = [git(['rev-parse', '--verify', '--end-of-options', `${safeRange}^{commit}`], absRoot)];
  }

  const results = commits.map((sha) => verifyCommit(absRoot, sha, policy));
  const provenCommits = results.filter((r) => r.hasTrailers && r.hasNote && r.ok).length;
  const failedCommits = results.filter((r) => !r.ok).length;

  let mapGrounded: boolean | null = null;
  let mapError: string | null = null;
  if (policy.compiledMap) {
    const g = lazyGroundMapToRepo(policy.compiledMap, absRoot, { strict: true });
    mapGrounded = g.ok;
    if (!g.ok) {
      const d0 = g.diagnostics[0];
      mapError = d0 ? `[${d0.code}] ${d0.message}` : 'T0 map grounding failed';
    }
  }

  return {
    ok: failedCommits === 0 && (mapGrounded === null || mapGrounded),
    repoRoot: absRoot,
    range,
    commitsChecked: results.length,
    provenCommits,
    failedCommits,
    mapGrounded,
    mapError,
    results,
  };
}

function resolveGitHooksDir(repoRoot: string): string {
  const absRoot = path.resolve(repoRoot);
  const raw = git(['rev-parse', '--git-path', 'hooks'], absRoot);
  return path.resolve(absRoot, raw);
}

const INSTALLED_GIT_FLY_BIN = fileURLToPath(new URL('../bin/git-fly.ts', import.meta.url));

function buildManagedHookBlock(hookKind: 'pre-commit' | 'pre-push', safeFbwDir: string): string {
  const quotedDir = shellSingleQuote(safeFbwDir);
  const quotedInstalledBin = shellSingleQuote(INSTALLED_GIT_FLY_BIN);
  const cliCall =
    hookKind === 'pre-commit'
      ? `hooks pre-commit --out-dir ${quotedDir}`
      : `hooks pre-push --out-dir ${quotedDir} --remote "\${1:-origin}"`;
  return `${HOOK_START_MARKER}
(
  if command -v git-fly >/dev/null 2>&1; then
    git-fly ${cliCall}
  elif command -v fbw >/dev/null 2>&1; then
    fbw ${cliCall}
  elif [ -x "./bin/git-fly.ts" ]; then
    node ./bin/git-fly.ts ${cliCall}
  elif [ -x "./node_modules/.bin/git-fly" ]; then
    ./node_modules/.bin/git-fly ${cliCall}
  elif [ -f ${quotedInstalledBin} ]; then
    node ${quotedInstalledBin} ${cliCall}
  else
    echo "[git-fly] git-fly / fbw CLI not found on PATH; skipping ${hookKind} hook" >&2
  fi
) || exit $?
${HOOK_END_MARKER}
`;
}

function buildManagedHookScript(hookKind: 'pre-commit' | 'pre-push', safeFbwDir: string): string {
  return `#!/bin/sh\n${buildManagedHookBlock(hookKind, safeFbwDir)}`;
}

/** Sync a managed `# >>> git-fly managed attributes >>>` block in `.gitattributes`. */
export function syncGitAttributes(
  repoRoot: string,
  compiledMap: CompiledMap | null,
  locks: readonly string[] = []
): boolean {
  const absRoot = path.resolve(repoRoot);
  const attrPath = path.join(absRoot, '.gitattributes');
  const lines: string[] = [ATTR_START_MARKER];
  if (compiledMap) {
    for (const z of compiledMap.zones) {
      for (const g of z.globs) {
        const rest = z.restricted ? ' fbw-restricted=true' : '';
        lines.push(`${normalizePosix(g)} fbw-zone=${z.name} fbw-tier=${z.tier}${rest}`);
      }
    }
  }
  for (const lk of locks) {
    lines.push(`${normalizePosix(lk)} fbw-lock=true`);
  }
  lines.push(ATTR_END_MARKER);
  const block = `${lines.join('\n')}\n`;

  const prev = fs.existsSync(attrPath) ? fs.readFileSync(attrPath, 'utf8') : '';
  const startIdx = prev.indexOf(ATTR_START_MARKER);
  const endIdx = prev.indexOf(ATTR_END_MARKER);
  let next: string;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = prev.slice(0, startIdx);
    const after = prev.slice(endIdx + ATTR_END_MARKER.length).replace(/^\r?\n/, '');
    next = `${before}${block}${after}`;
  } else if (prev.length > 0) {
    next = prev.endsWith('\n') ? `${prev}\n${block}` : `${prev}\n\n${block}`;
  } else {
    next = block;
  }

  if (next === prev) return false;
  fs.writeFileSync(attrPath, next, 'utf8');
  return true;
}

/** Install Git-native `pre-commit` and `pre-push` enforcement hooks into the repo's Git hooks directory. */
export function installGitHooks(
  opts: GitHooksInstallOptions = {},
  compiledMap: CompiledMap | null = null,
  locks: readonly string[] = []
): GitHooksInstallResult {
  const repoRoot = path.resolve(opts.repoRoot ?? process.cwd());
  const hooksDir = resolveGitHooksDir(repoRoot);
  const fbwDir = resolveEffectiveFbwDir(repoRoot, opts.fbwDir);
  const force = Boolean(opts.force);
  fs.mkdirSync(hooksDir, { recursive: true });

  const installed: string[] = [];
  const skipped: string[] = [];

  for (const kind of ['pre-commit', 'pre-push'] as const) {
    const hookPath = path.join(hooksDir, kind);
    const managedBlock = buildManagedHookBlock(kind, fbwDir);
    const managedFull = buildManagedHookScript(kind, fbwDir);
    if (fs.existsSync(hookPath)) {
      const existing = fs.readFileSync(hookPath, 'utf8');
      const startIdx = existing.indexOf(HOOK_START_MARKER);
      const endIdx = existing.indexOf(HOOK_END_MARKER);
      if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
        // Surgically replace only the managed block, preserving surrounding user commands
        const before = existing.slice(0, startIdx);
        const after = existing.slice(endIdx + HOOK_END_MARKER.length).replace(/^\r?\n/, '');
        const updated = `${before}${managedBlock}${after}`;
        fs.writeFileSync(hookPath, updated, 'utf8');
        fs.chmodSync(hookPath, 0o755);
        installed.push(kind);
      } else if (force) {
        fs.writeFileSync(hookPath, managedFull, 'utf8');
        fs.chmodSync(hookPath, 0o755);
        installed.push(kind);
      } else {
        skipped.push(kind);
      }
    } else {
      fs.writeFileSync(hookPath, managedFull, 'utf8');
      fs.chmodSync(hookPath, 0o755);
      installed.push(kind);
    }
  }

  const gitAttributesUpdated = opts.syncGitAttributes ? syncGitAttributes(repoRoot, compiledMap, locks) : false;

  return {
    ok: true,
    repoRoot,
    hooksDir,
    installed,
    skipped,
    gitAttributesUpdated,
  };
}

/** Remove managed `git-fly` Git hook blocks cleanly without deleting surrounding user hook code. */
export function uninstallGitHooks(repoRoot: string = process.cwd()): { readonly removed: string[]; readonly kept: string[] } {
  const absRoot = path.resolve(repoRoot);
  const hooksDir = resolveGitHooksDir(absRoot);
  const removed: string[] = [];
  const kept: string[] = [];
  for (const kind of ['pre-commit', 'pre-push'] as const) {
    const hookPath = path.join(hooksDir, kind);
    if (!fs.existsSync(hookPath)) continue;
    const text = fs.readFileSync(hookPath, 'utf8');
    const startIdx = text.indexOf(HOOK_START_MARKER);
    const endIdx = text.indexOf(HOOK_END_MARKER);
    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
      const before = text.slice(0, startIdx);
      const after = text.slice(endIdx + HOOK_END_MARKER.length).replace(/^\r?\n/, '');
      const remaining = `${before}${after}`;
      const meaningfulLines = remaining
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#!'));
      if (meaningfulLines.length === 0) {
        fs.unlinkSync(hookPath);
      } else {
        fs.writeFileSync(hookPath, remaining.endsWith('\n') ? remaining : `${remaining}\n`, 'utf8');
        fs.chmodSync(hookPath, 0o755);
      }
      removed.push(kind);
    } else if (text.includes(HOOK_START_MARKER)) {
      fs.unlinkSync(hookPath);
      removed.push(kind);
    } else {
      kept.push(kind);
    }
  }
  return { removed, kept };
}

/** Inspect installed Git hooks and `.gitattributes` status. */
export function getGitHooksStatus(repoRoot: string = process.cwd()): GitHooksStatusResult {
  const absRoot = path.resolve(repoRoot);
  const hooksDir = resolveGitHooksDir(absRoot);
  const hasManaged = (kind: string): boolean => {
    const p = path.join(hooksDir, kind);
    return fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes(HOOK_START_MARKER);
  };
  const attrPath = path.join(absRoot, '.gitattributes');
  const gitAttributesManaged = fs.existsSync(attrPath) && fs.readFileSync(attrPath, 'utf8').includes(ATTR_START_MARKER);
  return {
    repoRoot: absRoot,
    hooksDir,
    preCommitInstalled: hasManaged('pre-commit'),
    prePushInstalled: hasManaged('pre-push'),
    gitAttributesManaged,
  };
}

/**
 * Execute Git `pre-commit` guardrail:
 *   1. Hard-blocks staged edits/deletes/renames touching `envelope.locks` (unless `FBW_ALLOW_LOCK_EDIT=1`).
 *   2. Verifies `T0_MAP_GROUNDING` (`groundMapToRepo --strict`) when a compiled map is provided.
 *   3. Checks staged diff LOC against `envelope.measureLoc` when configured (unless `FBW_ALLOW_LARGE_COMMIT=1`).
 */
export function runPreCommitGuard(
  repoRoot: string,
  policy: {
    readonly locks?: readonly string[] | undefined;
    readonly measureLoc?: number | null | undefined;
    readonly compiledMap?: CompiledMap | null | undefined;
    readonly strictMap?: boolean | undefined;
    readonly strictLoc?: boolean | undefined;
  } = {}
): GitHookRunResult {
  const absRoot = path.resolve(repoRoot);
  const checks: CommitVerifyCheck[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  const rawStaged = git(['diff', '--cached', '--name-status', '-z'], absRoot, { trim: false });
  const stagedFiles = parseDiffNameStatusZ(rawStaged);

  const locks = policy.locks ?? [];
  if (locks.length > 0 && process.env['FBW_ALLOW_LOCK_EDIT'] !== '1') {
    const hits = stagedFiles.filter((fp) => locks.some((lk) => matchGlob(lk, fp)));
    if (hits.length > 0) {
      const msg = `Staged edit touches envelope-locked file(s): [${hits.join(', ')}] (set FBW_ALLOW_LOCK_EDIT=1 to override explicitly)`;
      checks.push({ name: 'staged_locks', status: 'FAIL', detail: msg });
      errors.push(msg);
    } else {
      checks.push({ name: 'staged_locks', status: 'PASS', detail: `0/${stagedFiles.length} staged files hit envelope locks` });
    }
  } else {
    checks.push({ name: 'staged_locks', status: 'SKIP', detail: locks.length === 0 ? 'No locks configured' : 'FBW_ALLOW_LOCK_EDIT=1 override active' });
  }

  if (policy.compiledMap) {
    // Always enforce E_MAP_DRIFT (undeclared cross-zone imports); only enforce E_MAP_EMPTY_ZONE when strictMap is requested
    const ground = lazyGroundMapToRepo(policy.compiledMap, absRoot, { strict: Boolean(policy.strictMap) });
    if (!ground.ok) {
      const d0 = ground.diagnostics[0];
      const msg = d0 ? `[${d0.code}] ${d0.message}` : 'T0 map grounding failed';
      checks.push({ name: 't0_map_grounding', status: 'FAIL', detail: msg });
      errors.push(msg);
    } else {
      checks.push({
        name: 't0_map_grounding',
        status: 'PASS',
        detail: `${ground.matchedFileCount} files grounded, 0 undeclared cross-zone edges`,
      });
    }
  } else {
    checks.push({ name: 't0_map_grounding', status: 'SKIP', detail: 'No repository map found' });
  }

  const measureLoc = policy.measureLoc ?? null;
  if (measureLoc !== null && measureLoc > 0 && process.env['FBW_ALLOW_LARGE_COMMIT'] !== '1') {
    const ignoredFiles = getLocIgnoredStagedFiles(absRoot, stagedFiles);
    const rawNum = git(['diff', '--cached', '--numstat', '-z'], absRoot, { trim: false });
    let stagedLoc = 0;
    let ignoredCount = 0;
    if (rawNum) {
      const tokens = rawNum.split('\0');
      let i = 0;
      while (i < tokens.length) {
        const rec = tokens[i];
        if (!rec) {
          i += 1;
          continue;
        }
        const firstTab = rec.indexOf('\t');
        const secondTab = firstTab === -1 ? -1 : rec.indexOf('\t', firstTab + 1);
        if (firstTab === -1 || secondTab === -1) {
          i += 1;
          continue;
        }
        const a = rec.slice(0, firstTab);
        const d = rec.slice(firstTab + 1, secondTab);
        const rawPath = rec.slice(secondTab + 1);
        let entryIgnored = false;
        if (rawPath === '') {
          // Rename or copy in `-z` format: `<add>\t<del>\t\0<oldPath>\0<newPath>\0`
          const oldPath = normalizePosix(tokens[i + 1] ?? '');
          const newPath = normalizePosix(tokens[i + 2] ?? '');
          entryIgnored = Boolean(newPath) && ignoredFiles.has(newPath) && (!oldPath || ignoredFiles.has(oldPath));
          i += 3;
        } else {
          const normPath = normalizePosix(rawPath);
          entryIgnored = Boolean(normPath) && ignoredFiles.has(normPath);
          i += 1;
        }
        if (entryIgnored) {
          ignoredCount += 1;
          continue;
        }
        if (a && a !== '-') stagedLoc += Number(a) || 0;
        if (d && d !== '-') stagedLoc += Number(d) || 0;
      }
    }
    const ignoredSuffix = ignoredCount > 0 ? ` (excluding ${ignoredCount} generated/artifact file(s))` : '';
    const enforceStrictLoc = Boolean(policy.strictLoc) || process.env['FBW_STRICT_LOC'] === '1';
    if (stagedLoc > measureLoc) {
      if (enforceStrictLoc) {
        const msg = `Staged diff (${stagedLoc} LOC${ignoredSuffix}) exceeds envelope measure <= ${measureLoc} LOC (set FBW_ALLOW_LARGE_COMMIT=1 to override)`;
        checks.push({ name: 'staged_measure_loc', status: 'FAIL', detail: msg });
        errors.push(msg);
      } else {
        const msg = `Advisory: staged diff (${stagedLoc} LOC${ignoredSuffix}) exceeds envelope measure <= ${measureLoc} LOC (pass --strict-loc or set FBW_STRICT_LOC=1 to hard-block)`;
        checks.push({ name: 'staged_measure_loc', status: 'PASS', detail: msg });
        warnings.push(msg);
      }
    } else {
      checks.push({ name: 'staged_measure_loc', status: 'PASS', detail: `${stagedLoc} LOC <= ${measureLoc} LOC${ignoredSuffix}` });
    }
  } else {
    checks.push({ name: 'staged_measure_loc', status: 'SKIP', detail: 'No LOC limit enforced' });
  }

  return {
    ok: errors.length === 0,
    hook: 'pre-commit',
    repoRoot: absRoot,
    checks,
    errors,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Parse Git's `pre-push` stdin lines (`<local ref> <local sha> <remote ref> <remote sha>`)
 * into concrete commit SHAs being pushed.
 */
export function parsePrePushStdinCommits(repoRoot: string, stdinText: string): string[] {
  const absRoot = path.resolve(repoRoot);
  const shas: string[] = [];
  const seen = new Set<string>();
  const addSha = (sha: string): void => {
    if (sha && !seen.has(sha)) {
      seen.add(sha);
      shas.push(sha);
    }
  };
  for (const rawLine of stdinText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const localSha = parts[1];
    const remoteRef = parts[2] ?? '';
    const remoteSha = parts[3] ?? '';
    if (!localSha || /^0+$/.test(localSha)) continue; // Branch deletion
    if (remoteRef.startsWith('refs/fbw/') || remoteRef.startsWith('refs/notes/')) continue;
    const safeLocal = validateGitRev(localSha, false);
    // Skip annotated tags pointing to non-commit Git objects (blobs or trees) cleanly
    try {
      git(['cat-file', '-e', `${safeLocal}^{commit}`], absRoot);
    } catch {
      continue;
    }
    let revArgs: string[];
    if (remoteSha && !/^0+$/.test(remoteSha)) {
      const safeRemote = validateGitRev(remoteSha, false);
      let hasRemoteObj = false;
      try {
        git(['cat-file', '-e', `${safeRemote}^{commit}`], absRoot);
        hasRemoteObj = true;
      } catch {
        hasRemoteObj = false;
      }
      revArgs = hasRemoteObj
        ? ['rev-list', '--reverse', '--end-of-options', `${safeRemote}..${safeLocal}`, '--']
        : ['rev-list', '--reverse', '--not', '--remotes', '--not', '--end-of-options', safeLocal, '--'];
    } else {
      revArgs = ['rev-list', '--reverse', '--not', '--remotes', '--not', '--end-of-options', safeLocal, '--'];
    }
    const raw = git(revArgs, absRoot);
    const list = raw ? raw.split('\n').filter(Boolean) : [];
    if (list.length > 0) {
      for (const s of list) addSha(s);
    } else {
      // Fallback when localSha is already present on another remote (e.g., pushing an existing commit to a new branch)
      const resolved = git(['rev-parse', '--verify', '--end-of-options', `${safeLocal}^{commit}`], absRoot);
      addSha(resolved);
    }
  }
  return shas;
}

/**
 * Execute Git `pre-push` guardrail:
 *   1. Enforces `T0_MAP_GROUNDING` (`strict: true`) when map exists.
 *   2. Checks active `FREEZE` NOTAMs read-only across BOTH local Control Tower and optional remote CAS Tower.
 *   3. Verifies EVERY pushed commit (from pre-push stdin tuples, explicit ranges, `@{u}..HEAD`, or `HEAD`).
 */
export function runPrePushGuard(
  repoRoot: string,
  policy: {
    readonly remote?: string | undefined;
    readonly locks?: readonly string[] | undefined;
    readonly measureLoc?: number | null | undefined;
    readonly compiledMap?: CompiledMap | null | undefined;
    readonly requireProof?: boolean | undefined;
    readonly stdinText?: string | undefined;
    readonly ranges?: readonly string[] | undefined;
  } = {}
): GitHookRunResult {
  const absRoot = path.resolve(repoRoot);
  const checks: CommitVerifyCheck[] = [];
  const errors: string[] = [];

  if (policy.compiledMap) {
    const ground = lazyGroundMapToRepo(policy.compiledMap, absRoot, { strict: true });
    if (!ground.ok) {
      const d0 = ground.diagnostics[0];
      const msg = d0 ? `[${d0.code}] ${d0.message}` : 'T0 map grounding failed';
      checks.push({ name: 't0_map_grounding', status: 'FAIL', detail: msg });
      errors.push(msg);
    } else {
      checks.push({
        name: 't0_map_grounding',
        status: 'PASS',
        detail: `${ground.matchedFileCount} files grounded, 0 undeclared edges`,
      });
    }
  } else {
    checks.push({ name: 't0_map_grounding', status: 'SKIP', detail: 'No repository map found' });
  }

  // Check active Control Tower FREEZE NOTAMs strictly READ-ONLY across BOTH local + remote Towers!
  const nowMs = Date.now();
  const freezeHits: string[] = [];
  let clearancesSeen = 0;
  let towerChecked = false;
  try {
    const localState = new GitNativeTowerStore(absRoot).readState();
    towerChecked = true;
    clearancesSeen += localState.clearances.filter((c) => c.expiresAtMs > nowMs).length;
    for (const n of localState.notams) {
      if (n.kind === 'FREEZE') {
        freezeHits.push(`local:${n.id}: ${n.summary}`);
      }
    }
  } catch {
    // Uninitialized local tower is non-fatal
  }

  if (policy.remote) {
    // Validate remote strictly (throws E_CLI on flag/ext:: injection — fail closed!)
    const safeRemote = validateGitRemoteName(policy.remote);
    try {
      const remoteState = new GitRemoteCasTowerStore(absRoot, { remote: safeRemote }).readState();
      towerChecked = true;
      clearancesSeen += remoteState.clearances.filter((c) => c.expiresAtMs > nowMs).length;
      for (const n of remoteState.notams) {
        if (n.kind === 'FREEZE') {
          freezeHits.push(`remote(${safeRemote}):${n.id}: ${n.summary}`);
        }
      }
    } catch (err) {
      if (err instanceof FbwError && err.code === 'E_CLI') throw err;
      // Offline or unconfigured remote ref is non-fatal while local freezes remain enforced
    }
  }

  if (freezeHits.length > 0 && process.env['FBW_IGNORE_FREEZE'] !== '1') {
    const msg = `Active Tower FREEZE NOTAM (${freezeHits.join(' | ')})`;
    checks.push({ name: 'tower_freeze', status: 'FAIL', detail: msg });
    errors.push(msg);
  } else if (towerChecked) {
    checks.push({ name: 'tower_freeze', status: 'PASS', detail: `0 active FREEZE NOTAMs (${clearancesSeen} active clearances)` });
  } else {
    checks.push({ name: 'tower_freeze', status: 'SKIP', detail: 'Control Tower check skipped (offline or uninitialized)' });
  }

  // Resolve ALL commits being pushed (stdin ref tuples -> explicit ranges -> @{u}..HEAD -> HEAD)
  const commitShas: string[] = [];
  const seenShas = new Set<string>();
  const addCommit = (sha: string): void => {
    if (sha && !seenShas.has(sha)) {
      seenShas.add(sha);
      commitShas.push(sha);
    }
  };

  if (policy.ranges && policy.ranges.length > 0) {
    for (const r of policy.ranges) {
      const safeR = validateGitRev(r, true);
      if (safeR.includes('..')) {
        const raw = git(['rev-list', '--reverse', '--end-of-options', safeR, '--'], absRoot);
        for (const s of raw ? raw.split('\n').filter(Boolean) : []) addCommit(s);
      } else {
        addCommit(git(['rev-parse', '--verify', '--end-of-options', `${safeR}^{commit}`], absRoot));
      }
    }
  } else if (policy.stdinText && policy.stdinText.trim().length > 0) {
    for (const s of parsePrePushStdinCommits(absRoot, policy.stdinText)) addCommit(s);
  } else {
    // Fallback: check unpushed commits relative to upstream @{u}..HEAD if configured, else HEAD
    let usedUpstream = false;
    try {
      git(['rev-parse', '--verify', '@{u}^{commit}'], absRoot);
      const raw = git(['rev-list', '--reverse', '@{u}..HEAD'], absRoot);
      for (const s of raw ? raw.split('\n').filter(Boolean) : []) addCommit(s);
      usedUpstream = true;
    } catch {
      usedUpstream = false;
    }
    if (!usedUpstream) {
      try {
        addCommit(git(['rev-parse', '--verify', 'HEAD^{commit}'], absRoot));
      } catch {
        // Repo has no commits yet
      }
    }
  }

  if (commitShas.length === 0) {
    checks.push({ name: 'pushed_commits_verify', status: 'SKIP', detail: 'No commits to verify' });
  } else {
    const commitFailures: string[] = [];
    for (const sha of commitShas) {
      const verified = verifyCommit(absRoot, sha, {
        locks: policy.locks,
        measureLoc: policy.measureLoc,
        compiledMap: null,
        requireProof: policy.requireProof,
        allowOverride: true,
      });
      if (!verified.ok) {
        commitFailures.push(...verified.errors);
      }
    }
    if (commitFailures.length > 0) {
      const detail = commitFailures.join('; ');
      checks.push({ name: 'pushed_commits_verify', status: 'FAIL', detail });
      errors.push(detail);
    } else {
      checks.push({
        name: 'pushed_commits_verify',
        status: 'PASS',
        detail: `${commitShas.length} pushed commit(s) verified clean`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    hook: 'pre-push',
    repoRoot: absRoot,
    checks,
    errors,
  };
}

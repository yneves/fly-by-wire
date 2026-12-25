import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { listLockEntries, listRepoFiles, matchGlob } from './globs.ts';
import type {
  AstSymbolsDelta,
  CommandResult,
  DiffLocMeasurement,
  LockEntryKind,
  LockTamperEntry,
  RunCleanCommandOptions,
  UnusedExport,
} from './types.ts';

const ALLOWLIST_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'] as const;

export function buildCleanEnv(
  extra: Record<string, string | number | boolean | null | undefined> = {}
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const k of ALLOWLIST_ENV) {
    const val = process.env[k];
    if (val !== undefined) clean[k] = val;
  }
  if (!clean['PATH']) clean['PATH'] = '/usr/local/bin:/usr/bin:/bin';
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null) clean[k] = String(v);
  }
  return clean;
}

export function normalizeErrorForHash(text: unknown): string {
  return String(text ?? '')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<TS>')
    .replace(/\bpid[=: ]+\d+/gi, 'pid=<PID>')
    .replace(/\b\d+ms\b/g, '<MS>')
    .replace(/\/tmp\/[^\s:]+/g, '<TMP>')
    .replace(/\/var\/folders\/[^\s:]+/g, '<TMP>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function hashError(text: unknown): string {
  const norm = normalizeErrorForHash(text);
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12);
}

export function runCleanCommand(
  cmd: string,
  { cwd, env = {}, timeoutMs = 60_000 }: RunCleanCommandOptions = {}
): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve) => {
    const start = Date.now();
    const child = spawn('/bin/sh', ['-c', cmd], {
      cwd,
      env: buildCleanEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        timedOut,
        stdout,
        stderr,
        durationMs: Date.now() - start,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(124);
    }, Math.max(100, timeoutMs));

    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.on('close', (code, signal) => {
      finish(timedOut ? 124 : (code ?? (signal ? 1 : 0)));
    });
    child.on('error', (err) => {
      stderr += String(err.message ?? err);
      finish(127);
    });
  });
}

export function git(args: readonly string[], cwd: string, { trim = true }: { readonly trim?: boolean } = {}): string {
  const out = execFileSync(
    'git',
    ['-c', 'user.name=fbw-conductor', '-c', 'user.email=conductor@fbw.local', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  return trim ? out.trim() : out;
}

export function createWorktree(repoRoot: string, worktreeDir: string, ref = 'HEAD'): string {
  fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });
  git(['worktree', 'add', '--detach', worktreeDir, ref], repoRoot);
  return worktreeDir;
}

export function removeWorktree(repoRoot: string, worktreeDir: string): void {
  try {
    git(['worktree', 'remove', '--force', worktreeDir], repoRoot);
  } catch {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    try {
      git(['worktree', 'prune'], repoRoot);
    } catch {}
  }
}

function hashLockEntry(absPath: string, kind: LockEntryKind): string {
  if (kind === 'symlink') {
    const target = fs.readlinkSync(absPath);
    return `symlink:${crypto.createHash('sha256').update(target, 'utf8').digest('hex')}`;
  }
  const buf = fs.readFileSync(absPath);
  return `file:${crypto.createHash('sha256').update(buf).digest('hex')}`;
}

export function snapshotLocks(dir: string, lockGlobs: readonly string[]): Map<string, string> {
  const snap = new Map<string, string>();
  if (lockGlobs.length === 0) return snap;
  for (const ent of listLockEntries(dir)) {
    if (lockGlobs.some((g) => matchGlob(g, ent.path))) {
      snap.set(ent.path, hashLockEntry(path.join(dir, ent.path), ent.kind));
    }
  }
  return snap;
}

export function verifyLocks(
  dir: string,
  beforeSnap: ReadonlyMap<string, string>,
  lockGlobs: readonly string[]
): LockTamperEntry[] {
  const tampered: LockTamperEntry[] = [];
  const seen = new Set<string>();
  for (const ent of listLockEntries(dir)) {
    if (!lockGlobs.some((g) => matchGlob(g, ent.path))) continue;
    seen.add(ent.path);
    const curHash = hashLockEntry(path.join(dir, ent.path), ent.kind);
    const prevHash = beforeSnap.get(ent.path);
    if (prevHash === undefined) {
      tampered.push({ file: ent.path, reason: ent.kind === 'symlink' ? 'created_symlink' : 'created' });
    } else if (curHash !== prevHash) {
      tampered.push({
        file: ent.path,
        reason: ent.kind === 'symlink' ? 'modified_symlink' : 'modified',
        prevHash: prevHash.slice(0, 16),
        curHash: curHash.slice(0, 16),
      });
    }
  }
  for (const rel of beforeSnap.keys()) {
    if (!seen.has(rel)) {
      tampered.push({ file: rel, reason: 'deleted' });
    }
  }
  return tampered;
}

/**
 * Exact NUL-delimited changed file list relative to `baseRef`, catching both
 * committed changes inside a lane worktree AND uncommitted/untracked edits/renames.
 */
export function getChangedFiles(dir: string, baseRef = 'HEAD'): string[] {
  const files = new Set<string>();

  // 1. Committed + staged + unstaged tracked changes vs baseRef (handles renames!)
  const diffRaw = git(['diff', '--name-status', '-z', baseRef], dir, { trim: false });
  if (diffRaw) {
    const parts = diffRaw.split('\0').filter((s) => s.length > 0);
    for (let i = 0; i < parts.length; i += 1) {
      const status = parts[i];
      if (status === undefined) continue;
      if (status.startsWith('R') || status.startsWith('C')) {
        const p1 = parts[i + 1];
        const p2 = parts[i + 2];
        if (p1) files.add(p1);
        if (p2) files.add(p2);
        i += 2;
      } else {
        const p1 = parts[i + 1];
        if (p1) files.add(p1);
        i += 1;
      }
    }
  }

  // 2. Untracked files & current porcelain status (safety net)
  const raw = git(['status', '--porcelain=v1', '-z', '-uall'], dir, { trim: false });
  if (raw) {
    const parts = raw.split('\0').filter((s) => s.length > 0);
    for (let i = 0; i < parts.length; i += 1) {
      const entry = parts[i];
      if (entry === undefined) continue;
      const status = entry.slice(0, 2);
      const filePath = entry.slice(3);
      if (filePath) files.add(filePath);
      if (status.includes('R') || status.includes('C')) {
        const nextPath = parts[i + 1];
        if (nextPath) files.add(nextPath);
        i += 1;
      }
    }
  }

  return [...files].sort();
}

export function measureDiffLoc(dir: string, baseRef = 'HEAD'): DiffLocMeasurement {
  const numstat = git(['diff', '--numstat', baseRef], dir);
  let added = 0;
  let deleted = 0;
  if (numstat) {
    for (const line of numstat.split('\n')) {
      const [a, d] = line.split('\t');
      if (a && a !== '-') added += Number(a) || 0;
      if (d && d !== '-') deleted += Number(d) || 0;
    }
  }
  const untrackedRaw = git(['ls-files', '--others', '--exclude-standard', '-z'], dir, { trim: false });
  if (untrackedRaw) {
    for (const rel of untrackedRaw.split('\0').filter(Boolean)) {
      const abs = path.join(dir, rel);
      try {
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink()) {
          added += 1;
          continue;
        }
        const text = fs.readFileSync(abs, 'utf8');
        const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
        added += trimmed === '' ? 0 : trimmed.split('\n').length;
      } catch {}
    }
  }
  return { added, deleted, total: added + deleted };
}

const EXPORT_SYM_LINE_RE =
  /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|const|let|class|type|interface|enum)\s+([A-Za-z0-9_]+)/;
const CODE_EXT_RE = /\.(?:m?js|cjs|tsx?|jsx?|mts|cts)$/i;

export function extractAstSymbolsDelta(dir: string, baseRef = 'HEAD'): AstSymbolsDelta {
  const diff = git(['diff', '-U0', baseRef], dir);
  const addedSymbols: string[] = [];
  const removedSymbols: string[] = [];
  const symDiffRe =
    /^[+-]\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|const|let|class|type|interface|enum)\s+([A-Za-z0-9_]+)/;
  if (diff) {
    for (const line of diff.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      const m = line.match(symDiffRe);
      const sym = m?.[1];
      if (sym) {
        if (line.startsWith('+')) addedSymbols.push(sym);
        else if (line.startsWith('-')) removedSymbols.push(sym);
      }
    }
  }
  // Scan untracked new source files as well so brand-new exports are captured
  const untrackedRaw = git(['ls-files', '--others', '--exclude-standard', '-z'], dir, { trim: false });
  if (untrackedRaw) {
    for (const rel of untrackedRaw.split('\0').filter(Boolean)) {
      if (!CODE_EXT_RE.test(rel)) continue;
      try {
        const text = fs.readFileSync(path.join(dir, rel), 'utf8');
        for (const line of text.split('\n')) {
          const m = line.match(EXPORT_SYM_LINE_RE);
          const sym = m?.[1];
          if (sym) addedSymbols.push(sym);
        }
      } catch {}
    }
  }
  return {
    addedSymbols: [...new Set(addedSymbols)].sort(),
    removedSymbols: [...new Set(removedSymbols)].sort(),
  };
}

export function findUnusedExports(dir: string, candidateFiles: readonly string[]): UnusedExport[] {
  const codeFiles = listRepoFiles(dir).filter((f) => CODE_EXT_RE.test(f));
  const fileContents = new Map<string, string>();
  for (const f of codeFiles) {
    try {
      fileContents.set(f, fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch {}
  }
  const unused: UnusedExport[] = [];
  for (const rel of candidateFiles) {
    if (!CODE_EXT_RE.test(rel)) continue;
    const text = fileContents.get(rel);
    if (!text) continue;
    for (const line of text.split('\n')) {
      const m = line.match(EXPORT_SYM_LINE_RE);
      const sym = m?.[1];
      if (!sym) continue;
      const symWordRe = new RegExp(`\\b${sym}\\b`);
      let referencedElsewhere = false;
      for (const [other, otherText] of fileContents.entries()) {
        if (other === rel) continue;
        if (symWordRe.test(otherText)) {
          referencedElsewhere = true;
          break;
        }
      }
      if (!referencedElsewhere) unused.push({ file: rel, symbol: sym });
    }
  }
  return unused;
}

export function getHeadAgeMs(dir: string): number {
  try {
    const ct = Number(git(['show', '-s', '--format=%ct', 'HEAD'], dir));
    if (!Number.isFinite(ct) || ct <= 0) return 0;
    return Math.max(0, Date.now() - ct * 1000);
  } catch {
    return 0;
  }
}

/**
 * Stages any uncommitted edits and squashes any agent-authored commits on top of
 * `baseRef` into a single commit parented cleanly on `baseRef`.
 */
export function finalizeLaneCommit(dir: string, baseRef: string, message: string): string | null {
  const dirty = git(['status', '--porcelain=v1', '-z'], dir, { trim: false });
  const initialHead = git(['rev-parse', 'HEAD'], dir);
  if (!dirty && initialHead === baseRef) return null;
  if (dirty) {
    git(['add', '-A'], dir);
  }
  if (initialHead !== baseRef) {
    git(['reset', '--soft', baseRef], dir);
  }
  const staged = git(['diff', '--cached', '--name-only'], dir);
  if (!staged) return null;
  // Conductor already enforced lock integrity, lane ownership, and diff-LOC shock caps;
  // bypass repo pre-commit hooks so detached worktree commits never crash or mutate post-gate.
  git(['commit', '--no-verify', '-m', message], dir);
  return git(['rev-parse', '--short', 'HEAD'], dir);
}

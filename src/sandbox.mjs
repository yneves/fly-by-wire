import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { listLockEntries, listRepoFiles, matchGlob } from './globs.mjs';

const ALLOWLIST_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'];

export function buildCleanEnv(extra = {}) {
  const clean = {};
  for (const k of ALLOWLIST_ENV) {
    if (process.env[k] !== undefined) clean[k] = process.env[k];
  }
  if (!clean.PATH) clean.PATH = '/usr/local/bin:/usr/bin:/bin';
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null) clean[k] = String(v);
  }
  return clean;
}

export function normalizeErrorForHash(text) {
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

export function hashError(text) {
  const norm = normalizeErrorForHash(text);
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12);
}

export function runCleanCommand(cmd, { cwd, env = {}, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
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

    const finish = (exitCode) => {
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
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(124);
    }, Math.max(100, timeoutMs));

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code, signal) => {
      finish(timedOut ? 124 : (code ?? (signal ? 1 : 0)));
    });
    child.on('error', (err) => {
      stderr += String(err.message ?? err);
      finish(127);
    });
  });
}

export function git(args, cwd, { trim = true } = {}) {
  const out = execFileSync(
    'git',
    ['-c', 'user.name=fbw-conductor', '-c', 'user.email=conductor@fbw.local', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  return trim ? out.trim() : out;
}

export function createWorktree(repoRoot, worktreeDir, ref = 'HEAD') {
  fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });
  git(['worktree', 'add', '--detach', worktreeDir, ref], repoRoot);
  return worktreeDir;
}

export function removeWorktree(repoRoot, worktreeDir) {
  try {
    git(['worktree', 'remove', '--force', worktreeDir], repoRoot);
  } catch {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    try { git(['worktree', 'prune'], repoRoot); } catch {}
  }
}

function hashLockEntry(absPath, kind) {
  if (kind === 'symlink') {
    const target = fs.readlinkSync(absPath);
    return `symlink:${crypto.createHash('sha256').update(target, 'utf8').digest('hex')}`;
  }
  const buf = fs.readFileSync(absPath);
  return `file:${crypto.createHash('sha256').update(buf).digest('hex')}`;
}

export function snapshotLocks(dir, lockGlobs) {
  const snap = new Map();
  if (!lockGlobs || lockGlobs.length === 0) return snap;
  for (const ent of listLockEntries(dir)) {
    if (lockGlobs.some((g) => matchGlob(g, ent.path))) {
      snap.set(ent.path, hashLockEntry(path.join(dir, ent.path), ent.kind));
    }
  }
  return snap;
}

export function verifyLocks(dir, beforeSnap, lockGlobs) {
  const tampered = [];
  const seen = new Set();
  for (const ent of listLockEntries(dir)) {
    if (!lockGlobs.some((g) => matchGlob(g, ent.path))) continue;
    seen.add(ent.path);
    const curHash = hashLockEntry(path.join(dir, ent.path), ent.kind);
    if (!beforeSnap.has(ent.path)) {
      tampered.push({ file: ent.path, reason: ent.kind === 'symlink' ? 'created_symlink' : 'created' });
    } else if (curHash !== beforeSnap.get(ent.path)) {
      tampered.push({
        file: ent.path,
        reason: ent.kind === 'symlink' ? 'modified_symlink' : 'modified',
        prevHash: beforeSnap.get(ent.path).slice(0, 16),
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
export function getChangedFiles(dir, baseRef = 'HEAD') {
  const files = new Set();

  // 1. Committed + staged + unstaged tracked changes vs baseRef (handles renames!)
  const diffRaw = git(['diff', '--name-status', '-z', baseRef], dir, { trim: false });
  if (diffRaw) {
    const parts = diffRaw.split('\0').filter((s) => s.length > 0);
    for (let i = 0; i < parts.length; i += 1) {
      const status = parts[i];
      if (status.startsWith('R') || status.startsWith('C')) {
        if (parts[i + 1]) files.add(parts[i + 1]);
        if (parts[i + 2]) files.add(parts[i + 2]);
        i += 2;
      } else {
        if (parts[i + 1]) files.add(parts[i + 1]);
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
      const status = entry.slice(0, 2);
      const filePath = entry.slice(3);
      if (filePath) files.add(filePath);
      if (status.includes('R') || status.includes('C')) {
        if (parts[i + 1]) files.add(parts[i + 1]);
        i += 1;
      }
    }
  }

  return [...files].sort();
}

export function measureDiffLoc(dir, baseRef = 'HEAD') {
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

const EXPORT_SYM_LINE_RE = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|const|let|class|type|interface|enum)\s+([A-Za-z0-9_]+)/;

export function extractAstSymbolsDelta(dir, baseRef = 'HEAD') {
  const diff = git(['diff', '-U0', baseRef], dir);
  const addedSymbols = [];
  const removedSymbols = [];
  const symDiffRe = /^[+-]\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|const|let|class|type|interface|enum)\s+([A-Za-z0-9_]+)/;
  if (diff) {
    for (const line of diff.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      const m = line.match(symDiffRe);
      if (m) {
        if (line.startsWith('+')) addedSymbols.push(m[1]);
        else if (line.startsWith('-')) removedSymbols.push(m[1]);
      }
    }
  }
  // Scan untracked new source files as well so brand-new exports are captured
  const untrackedRaw = git(['ls-files', '--others', '--exclude-standard', '-z'], dir, { trim: false });
  if (untrackedRaw) {
    for (const rel of untrackedRaw.split('\0').filter(Boolean)) {
      if (!/\.(?:m?js|cjs|tsx?|jsx?)$/i.test(rel)) continue;
      try {
        const text = fs.readFileSync(path.join(dir, rel), 'utf8');
        for (const line of text.split('\n')) {
          const m = line.match(EXPORT_SYM_LINE_RE);
          if (m) addedSymbols.push(m[1]);
        }
      } catch {}
    }
  }
  return {
    addedSymbols: [...new Set(addedSymbols)].sort(),
    removedSymbols: [...new Set(removedSymbols)].sort(),
  };
}

export function findUnusedExports(dir, candidateFiles) {
  const codeFiles = listRepoFiles(dir).filter((f) => /\.(?:m?js|cjs|tsx?|jsx?)$/i.test(f));
  const fileContents = new Map();
  for (const f of codeFiles) {
    try { fileContents.set(f, fs.readFileSync(path.join(dir, f), 'utf8')); } catch {}
  }
  const unused = [];
  for (const rel of candidateFiles) {
    if (!/\.(?:m?js|cjs|tsx?|jsx?)$/i.test(rel)) continue;
    const text = fileContents.get(rel);
    if (!text) continue;
    for (const line of text.split('\n')) {
      const m = line.match(EXPORT_SYM_LINE_RE);
      if (!m) continue;
      const sym = m[1];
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

export function getHeadAgeMs(dir) {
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
export function finalizeLaneCommit(dir, baseRef, message) {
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
  git(['commit', '-m', message], dir);
  return git(['rev-parse', '--short', 'HEAD'], dir);
}

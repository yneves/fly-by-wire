import fs from 'node:fs';
import path from 'node:path';
import type { LockEntry } from './types.ts';

const SKIP_DIRS = new Set<string>([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.fly',
  '.fbw',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.turbo',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'vendor',
]);

const GLOB_REGEXP_CACHE = new Map<string, RegExp>();
const MAX_GLOB_CACHE_SIZE = 8192;

export function isEmptyOrDotPath(p: unknown): boolean {
  const raw = String(p ?? '').replaceAll('\\', '/').trim();
  if (!raw) return true;
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) return false;
  if (raw.split('/').includes('..')) return false;
  const norm = path.posix.normalize(raw);
  return norm === '.' || norm === './';
}

export function isUnsafeRepoPath(p: unknown): boolean {
  const raw = String(p ?? '').replaceAll('\\', '/').trim();
  if (!raw) return false;
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) return true;
  if (raw.split('/').includes('..')) return true;
  const norm = path.posix.normalize(raw);
  return norm.startsWith('/') || norm === '..' || norm.startsWith('../');
}

export function normalizePosix(p: unknown): string {
  const raw = String(p ?? '').replaceAll('\\', '/').trim();
  if (!raw) return '';
  let norm = path.posix.normalize(raw);
  if (norm === '.' || norm === './') return '';
  while (norm.startsWith('./')) norm = norm.slice(2);
  if (norm.length > 1) norm = norm.replace(/\/+$/, '');
  return norm;
}

export function globToRegExp(glob: string): RegExp {
  const g = normalizePosix(glob);
  const cached = GLOB_REGEXP_CACHE.get(g);
  if (cached) return cached;
  let re = '^';
  for (let i = 0; i < g.length; i += 1) {
    const ch = g[i];
    if (ch === undefined) continue;
    if (ch === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/' && (i === 0 || g[i - 1] === '/')) {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  const compiled = new RegExp(re);
  if (GLOB_REGEXP_CACHE.size >= MAX_GLOB_CACHE_SIZE) GLOB_REGEXP_CACHE.clear();
  GLOB_REGEXP_CACHE.set(g, compiled);
  return compiled;
}

export function matchGlob(glob: string, filePath: string): boolean {
  const g = normalizePosix(glob);
  const f = normalizePosix(filePath);
  if (!g.includes('*') && !g.includes('?')) return g === f;
  return globToRegExp(g).test(f);
}

function splitSegments(glob: string): string[] {
  return normalizePosix(glob).split('/').filter(Boolean);
}

function segMayOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (a === '*' || b === '*') return true;
  const reA = globToRegExp(a);
  const reB = globToRegExp(b);
  if (reA.test(b.replace(/[*?]/g, 'x')) || reB.test(a.replace(/[*?]/g, 'x'))) return true;
  const aHasWild = /[*?]/.test(a);
  const bHasWild = /[*?]/.test(b);
  if (aHasWild && bHasWild) {
    const aParts = a.split(/[*?]/);
    const bParts = b.split(/[*?]/);
    const aLit = aParts[0] ?? '';
    const bLit = bParts[0] ?? '';
    const aEnd = aParts.at(-1) ?? '';
    const bEnd = bParts.at(-1) ?? '';
    const prefixOk = aLit.startsWith(bLit) || bLit.startsWith(aLit);
    const suffixOk = aEnd.endsWith(bEnd) || bEnd.endsWith(aEnd);
    return prefixOk && suffixOk;
  }
  if (aHasWild) return reA.test(b);
  if (bHasWild) return reB.test(a);
  return false;
}

/**
 * Conservative static overlap check between two POSIX path globs.
 * Handles both standalone `**` segments and intra-segment `**` (e.g. `src/**.ts`).
 */
export function globsMayOverlap(rawA: string, rawB: string): boolean {
  const a = normalizePosix(rawA);
  const b = normalizePosix(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (matchGlob(a, b) || matchGlob(b, a)) return true;

  // Conservative prefix/suffix check when either glob contains intra-segment `**`
  const hasIntraDoubleStar = (g: string): boolean =>
    g.split('/').some((seg) => seg.includes('**') && seg !== '**');
  if (hasIntraDoubleStar(a) || hasIntraDoubleStar(b)) {
    const litPrefix = (g: string): string => g.split(/[*?]/)[0] ?? '';
    const litSuffix = (g: string): string => g.split(/[*?]/).at(-1) ?? '';
    const pa = litPrefix(a);
    const pb = litPrefix(b);
    const sa = litSuffix(a);
    const sb = litSuffix(b);
    const prefixOk = pa.startsWith(pb) || pb.startsWith(pa);
    const suffixOk =
      !sa.includes('.') ||
      !sb.includes('.') ||
      sa.endsWith(sb) ||
      sb.endsWith(sa);
    return prefixOk && suffixOk;
  }

  const sa = splitSegments(a);
  const sb = splitSegments(b);
  const memo = new Map<string, boolean>();

  function dp(i: number, j: number): boolean {
    if (i === sa.length && j === sb.length) return true;
    const key = `${i}:${j}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let ok = false;
    const segA = sa[i];
    const segB = sb[j];
    if (segA === '**') {
      ok = dp(i + 1, j) || (j < sb.length && dp(i, j + 1));
    } else if (segB === '**') {
      ok = dp(i, j + 1) || (i < sa.length && dp(i + 1, j));
    } else if (segA !== undefined && segB !== undefined && segMayOverlap(segA, segB)) {
      ok = dp(i + 1, j + 1);
    }
    memo.set(key, ok);
    return ok;
  }

  return dp(0, 0);
}

/**
 * Sound single-segment wildcard containment: returns true ONLY when every string
 * matching `subSeg` is guaranteed to also match `supSeg` (zero false positives).
 */
function segCoversSeg(supSeg: string, subSeg: string): boolean {
  if (supSeg === subSeg) return true;
  if (supSeg === '*') return true;
  if (!/[*?]/.test(subSeg)) return matchGlob(supSeg, subSeg);

  const memo = new Map<string, boolean>();
  function dp(i: number, j: number): boolean {
    if (i === supSeg.length && j === subSeg.length) return true;
    const key = `${i}:${j}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let ok = false;
    const chSup = supSeg[i];
    const chSub = subSeg[j];
    if (chSup === '*') {
      // `*` in supSeg covers 0 or more chars (or wildcards) in subSeg
      ok = dp(i + 1, j) || (j < subSeg.length && dp(i, j + 1));
    } else if (chSup === '?' && chSub !== undefined) {
      // `?` in supSeg covers any single literal char or `?` in subSeg, never `*`
      ok = chSub !== '*' && dp(i + 1, j + 1);
    } else if (chSup !== undefined && chSub !== undefined && chSup === chSub) {
      ok = dp(i + 1, j + 1);
    }
    memo.set(key, ok);
    return ok;
  }
  return dp(0, 0);
}

/**
 * Sound conservative static containment check: returns true ONLY when every path
 * matching `subRaw` is guaranteed to also match `supRaw` (zero false positives).
 * Supports multi-level `**`, `*`, and `?` segments (e.g. `src/**\/*.ts`, `packages/*\/src/**`).
 */
export function globCoversGlob(supRaw: string, subRaw: string): boolean {
  const sup = normalizePosix(supRaw);
  const sub = normalizePosix(subRaw);
  if (!sup || !sub) return false;
  if (sup === sub) return true;
  if (sup === '**') return true;
  if (!/[*?]/.test(sub)) return matchGlob(sup, sub);

  const sa = splitSegments(sup);
  const sb = splitSegments(sub);
  const hasIntraDoubleStar = (seg: string): boolean => seg.includes('**') && seg !== '**';
  const memo = new Map<string, boolean>();

  function dp(i: number, j: number): boolean {
    if (i === sa.length && j === sb.length) return true;
    const key = `${i}:${j}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let ok = false;
    const segA = sa[i];
    const segB = sb[j];
    if (segA === '**') {
      if (i === sa.length - 1 && sa.length > 1) {
        // Trailing `prefix/**` matches `prefix/.*` (requires >= 1 segment after prefix)
        ok = j < sb.length;
      } else {
        // Leading/middle `**` matches 0 or more segments in sub (including `**`)
        ok = dp(i + 1, j) || (j < sb.length && dp(i, j + 1));
      }
    } else if (segA !== undefined && segB !== undefined) {
      if (segB === '**' || hasIntraDoubleStar(segB)) {
        ok = segA === segB && dp(i + 1, j + 1);
      } else if (hasIntraDoubleStar(segA)) {
        ok = segA === segB && dp(i + 1, j + 1);
      } else {
        ok = segCoversSeg(segA, segB) && dp(i + 1, j + 1);
      }
    }
    memo.set(key, ok);
    return ok;
  }

  return dp(0, 0);
}

export function listRepoFiles(rootDir: string): string[] {
  const results: string[] = [];
  function walk(absDir: string, relDir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(path.join(absDir, ent.name), relDir ? `${relDir}/${ent.name}` : ent.name);
      } else if (ent.isFile()) {
        results.push(relDir ? `${relDir}/${ent.name}` : ent.name);
      }
    }
  }
  walk(rootDir, '');
  results.sort();
  return results;
}

/**
 * Enumerates regular files AND symlinks across the entire worktree (excluding only `.git`)
 * so lock verification catches symlink substitution and hidden-dir tampering.
 */
export function listLockEntries(rootDir: string): LockEntry[] {
  const results: LockEntry[] = [];
  function walk(absDir: string, relDir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === '.git') continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) {
        results.push({ path: rel, kind: 'symlink' });
      } else if (ent.isDirectory()) {
        walk(path.join(absDir, ent.name), rel);
      } else if (ent.isFile()) {
        results.push({ path: rel, kind: 'file' });
      }
    }
  }
  walk(rootDir, '');
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

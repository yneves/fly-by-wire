import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.fbw', '.next', 'coverage']);

export function isEmptyOrDotPath(p) {
  const raw = String(p ?? '').replaceAll('\\', '/').trim();
  if (!raw) return true;
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) return false;
  if (raw.split('/').includes('..')) return false;
  const norm = path.posix.normalize(raw);
  return norm === '.' || norm === './';
}

export function isUnsafeRepoPath(p) {
  const raw = String(p ?? '').replaceAll('\\', '/').trim();
  if (!raw) return false;
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) return true;
  if (raw.split('/').includes('..')) return true;
  const norm = path.posix.normalize(raw);
  return norm.startsWith('/') || norm === '..' || norm.startsWith('../');
}

export function normalizePosix(p) {
  const raw = String(p ?? '').replaceAll('\\', '/').trim();
  if (!raw) return '';
  let norm = path.posix.normalize(raw);
  if (norm === '.' || norm === './') return '';
  while (norm.startsWith('./')) norm = norm.slice(2);
  if (norm.length > 1) norm = norm.replace(/\/+$/, '');
  return norm;
}

export function globToRegExp(glob) {
  const g = normalizePosix(glob);
  let re = '^';
  for (let i = 0; i < g.length; i += 1) {
    const ch = g[i];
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
  return new RegExp(re);
}

export function matchGlob(glob, filePath) {
  return globToRegExp(glob).test(normalizePosix(filePath));
}

function splitSegments(glob) {
  return normalizePosix(glob).split('/').filter(Boolean);
}

function segMayOverlap(a, b) {
  if (a === b) return true;
  if (a === '*' || b === '*') return true;
  const reA = globToRegExp(a);
  const reB = globToRegExp(b);
  if (reA.test(b.replace(/[*?]/g, 'x')) || reB.test(a.replace(/[*?]/g, 'x'))) return true;
  const aHasWild = /[*?]/.test(a);
  const bHasWild = /[*?]/.test(b);
  if (aHasWild && bHasWild) {
    const aLit = a.split(/[*?]/)[0];
    const bLit = b.split(/[*?]/)[0];
    const aEnd = a.split(/[*?]/).at(-1);
    const bEnd = b.split(/[*?]/).at(-1);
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
export function globsMayOverlap(rawA, rawB) {
  const a = normalizePosix(rawA);
  const b = normalizePosix(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (matchGlob(a, b) || matchGlob(b, a)) return true;

  // Conservative prefix/suffix check when either glob contains intra-segment `**`
  const hasIntraDoubleStar = (g) => g.split('/').some((seg) => seg.includes('**') && seg !== '**');
  if (hasIntraDoubleStar(a) || hasIntraDoubleStar(b)) {
    const litPrefix = (g) => g.split(/[*?]/)[0];
    const litSuffix = (g) => g.split(/[*?]/).at(-1);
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
  const memo = new Map();

  function dp(i, j) {
    if (i === sa.length && j === sb.length) return true;
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let ok = false;
    if (i < sa.length && sa[i] === '**') {
      ok = dp(i + 1, j) || (j < sb.length && dp(i, j + 1));
    } else if (j < sb.length && sb[j] === '**') {
      ok = dp(i, j + 1) || (i < sa.length && dp(i + 1, j));
    } else if (i < sa.length && j < sb.length && segMayOverlap(sa[i], sb[j])) {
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
function segCoversSeg(supSeg, subSeg) {
  if (supSeg === subSeg) return true;
  if (supSeg === '*') return true;
  if (!/[*?]/.test(subSeg)) return matchGlob(supSeg, subSeg);

  const memo = new Map();
  function dp(i, j) {
    if (i === supSeg.length && j === subSeg.length) return true;
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let ok = false;
    if (i < supSeg.length && supSeg[i] === '*') {
      // `*` in supSeg covers 0 or more chars (or wildcards) in subSeg
      ok = dp(i + 1, j) || (j < subSeg.length && dp(i, j + 1));
    } else if (i < supSeg.length && j < subSeg.length && supSeg[i] === '?') {
      // `?` in supSeg covers any single literal char or `?` in subSeg, never `*`
      ok = subSeg[j] !== '*' && dp(i + 1, j + 1);
    } else if (i < supSeg.length && j < subSeg.length && supSeg[i] === subSeg[j]) {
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
export function globCoversGlob(supRaw, subRaw) {
  const sup = normalizePosix(supRaw);
  const sub = normalizePosix(subRaw);
  if (!sup || !sub) return false;
  if (sup === sub) return true;
  if (sup === '**') return true;
  if (!/[*?]/.test(sub)) return matchGlob(sup, sub);

  const sa = splitSegments(sup);
  const sb = splitSegments(sub);
  const hasIntraDoubleStar = (seg) => seg.includes('**') && seg !== '**';
  const memo = new Map();

  function dp(i, j) {
    if (i === sa.length && j === sb.length) return true;
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let ok = false;
    if (i < sa.length && sa[i] === '**') {
      if (i === sa.length - 1 && sa.length > 1) {
        // Trailing `prefix/**` matches `prefix/.*` (requires >= 1 segment after prefix)
        ok = j < sb.length;
      } else {
        // Leading/middle `**` matches 0 or more segments in sub (including `**`)
        ok = dp(i + 1, j) || (j < sb.length && dp(i, j + 1));
      }
    } else if (i < sa.length && j < sb.length) {
      if (sb[j] === '**' || hasIntraDoubleStar(sb[j])) {
        ok = sa[i] === sb[j] && dp(i + 1, j + 1);
      } else if (hasIntraDoubleStar(sa[i])) {
        ok = sa[i] === sb[j] && dp(i + 1, j + 1);
      } else {
        ok = segCoversSeg(sa[i], sb[j]) && dp(i + 1, j + 1);
      }
    }
    memo.set(key, ok);
    return ok;
  }

  return dp(0, 0);
}

export function listRepoFiles(rootDir) {
  const results = [];
  function walk(absDir, relDir) {
    let entries;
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
export function listLockEntries(rootDir) {
  const results = [];
  function walk(absDir, relDir) {
    let entries;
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

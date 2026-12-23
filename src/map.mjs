import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeDiagnostic } from './errors.mjs';
import { globsMayOverlap, isEmptyOrDotPath, isUnsafeRepoPath, listRepoFiles, matchGlob, normalizePosix } from './globs.mjs';

const VALID_TIERS = new Set(['docs', 'internal', 'contract', 'security']);
const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const CODE_FILE_RE = /\.(?:m?js|cjs|tsx?|jsx?|mts|cts)$/i;

function stableStringify(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function computeMapHash(compiledMap) {
  const { mapHash: _ignored, ...core } = compiledMap;
  return crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
}

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'else', 'do',
]);
const REGEX_PREV_PUNCTS = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '>', '=>',
]);

/**
 * Tokenize JS/TS source across multiple lines while stripping comments and
 * isolating string/template/regex literals so comment/string contents never
 * produce false imports and multi-line imports/exports are captured accurately.
 */
function tokenizeJsForImports(src) {
  const tokens = [];
  let i = 0;
  let line = 1;

  const prevEndsExpression = () => {
    if (tokens.length === 0) return false;
    const prev = tokens[tokens.length - 1];
    if (prev.type === 'NUMBER' || prev.type === 'STRING' || prev.type === 'TEMPLATE' || prev.type === 'REGEX' || prev.type === 'POSTFIX_BANG') {
      return true;
    }
    if (prev.type === 'IDENT') return !REGEX_PREV_KEYWORDS.has(prev.value);
    if (prev.type === 'PUNCT') return prev.value === ')' || prev.value === ']' || prev.value === '}';
    return false;
  };

  const prevCanPrecedeRegex = () => {
    if (tokens.length === 0) return true;
    const prev = tokens[tokens.length - 1];
    if (prev.type === 'PUNCT') return REGEX_PREV_PUNCTS.has(prev.value);
    if (prev.type === 'IDENT') return REGEX_PREV_KEYWORDS.has(prev.value);
    if (prev.type === 'TEMPLATE_OPEN') return true;
    return false;
  };

  function scanTokens(stopAtClosingBrace = false) {
    let braceDepth = 0;
    while (i < src.length) {
      const ch = src[i];
      const next = src[i + 1];

      if (ch === '\n') {
        line += 1;
        i += 1;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        i += 1;
        continue;
      }

      // Line comment
      if (ch === '/' && next === '/') {
        i += 2;
        while (i < src.length && src[i] !== '\n') i += 1;
        continue;
      }
      // Block comment
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
          if (src[i] === '\n') line += 1;
          i += 1;
        }
        i += 2;
        continue;
      }

      if (stopAtClosingBrace) {
        if (ch === '{') {
          braceDepth += 1;
          tokens.push({ type: 'PUNCT', value: '{', line });
          i += 1;
          continue;
        }
        if (ch === '}') {
          if (braceDepth === 0) {
            i += 1;
            tokens.push({ type: 'TEMPLATE_CLOSE', value: '}', line });
            return;
          }
          braceDepth -= 1;
          tokens.push({ type: 'PUNCT', value: '}', line });
          i += 1;
          continue;
        }
      }

      // Regex literal (never starts on //, /*, or JSX `/>`, and never splits `//` or `/*` comments)
      if (ch === '/' && next !== '>' && prevCanPrecedeRegex()) {
        const startLine = line;
        i += 1;
        let inClass = false;
        while (i < src.length && src[i] !== '\n') {
          if (src[i] === '\\') {
            if (src[i + 1] === '\n') break;
            i += 2;
            continue;
          }
          if (src[i] === '[') inClass = true;
          else if (src[i] === ']') inClass = false;
          else if (!inClass && src[i] === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
            // Stop without consuming `/` so real `//` or `/*` comment delimiters stay intact
            break;
          } else if (src[i] === '/' && !inClass) {
            i += 1;
            while (i < src.length && /[a-z]/i.test(src[i])) i += 1;
            break;
          }
          i += 1;
        }
        tokens.push({ type: 'REGEX', value: '', line: startLine });
        continue;
      }

      // Quoted string literal (JS/TS single/double quotes terminate at unescaped \n, protecting JSX apostrophes!)
      if (ch === '\'' || ch === '"') {
        const quote = ch;
        const startLine = line;
        i += 1;
        let val = '';
        let closed = false;
        while (i < src.length) {
          const c = src[i];
          if (c === '\n') {
            // Unescaped newline ends malformed/JSX-apostrophe string safely without swallowing next line
            break;
          }
          if (c === '\\') {
            if (src[i + 1] === '\n') line += 1;
            else if (src[i + 1] === '\r' && src[i + 2] === '\n') { line += 1; i += 3; continue; }
            else val += src[i + 1] ?? '';
            i += 2;
            continue;
          }
          if (c === quote) {
            i += 1;
            closed = true;
            break;
          }
          val += c;
          i += 1;
        }
        if (closed) {
          tokens.push({ type: 'STRING', value: val, line: startLine });
        }
        continue;
      }

      // Template literal (recursively tokenizes `${...}` expressions so imports & comments inside `${...}` work!)
      if (ch === '`') {
        const startLine = line;
        i += 1;
        let val = '';
        let hasExpr = false;
        while (i < src.length) {
          const c = src[i];
          if (c === '\\') {
            if (src[i + 1] === '\n') line += 1;
            else if (src[i + 1] === '\r' && src[i + 2] === '\n') { line += 1; i += 3; continue; }
            else val += src[i + 1] ?? '';
            i += 2;
            continue;
          }
          if (c === '$' && src[i + 1] === '{') {
            hasExpr = true;
            i += 2;
            tokens.push({ type: 'TEMPLATE_OPEN', value: '${', line });
            scanTokens(true);
            continue;
          }
          if (c === '`') {
            i += 1;
            break;
          }
          if (c === '\n') line += 1;
          val += c;
          i += 1;
        }
        tokens.push({ type: hasExpr ? 'TEMPLATE' : 'STRING', value: hasExpr ? '' : val, line: startLine });
        continue;
      }

      // Numeric literal
      if (/\d/.test(ch)) {
        const startLine = line;
        let end = i + 1;
        while (end < src.length && /[0-9a-zA-Z_.]/.test(src[end])) end += 1;
        tokens.push({ type: 'NUMBER', value: src.slice(i, end), line: startLine });
        i = end;
        continue;
      }

      // Identifier / keyword
      if (/[A-Za-z_$]/.test(ch)) {
        const startLine = line;
        let end = i + 1;
        while (end < src.length && /[A-Za-z0-9_$]/.test(src[end])) end += 1;
        tokens.push({ type: 'IDENT', value: src.slice(i, end), line: startLine });
        i = end;
        continue;
      }

      // Distinguish TS postfix non-null assertion `!` from prefix logical NOT `!`
      if (ch === '!' && next !== '=') {
        tokens.push({ type: prevEndsExpression() ? 'POSTFIX_BANG' : 'PUNCT', value: '!', line });
        i += 1;
        continue;
      }

      // Increment/decrement operators (keep `++` / `--` out of REGEX_PREV_PUNCTS so `a++ / 2` isn't regex!)
      if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
        tokens.push({ type: 'PUNCT', value: `${ch}${next}`, line });
        i += 2;
        continue;
      }

      // Arrow or single punctuation
      if (ch === '=' && next === '>') {
        tokens.push({ type: 'PUNCT', value: '=>', line });
        i += 2;
        continue;
      }
      tokens.push({ type: 'PUNCT', value: ch, line });
      i += 1;
    }
  }

  scanTokens(false);
  return tokens;
}

/**
 * Extract relative JS/TS import/export/require specifiers across single- and
 * multi-line statements (including inside `${...}`, TSX/JSX, `import x = require(...)`,
 * `.`/`..` directory specs, and `from`-named bindings) with 1-indexed line numbers.
 */
export function extractRelativeImports(source) {
  const tokens = tokenizeJsForImports(source);
  const results = [];
  const pushIfRel = (spec, line) => {
    if (
      typeof spec === 'string' &&
      (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../'))
    ) {
      results.push({ spec, line });
    }
  };

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const t = tokens[idx];
    const prev = idx > 0 ? tokens[idx - 1] : null;
    const isMember = prev?.type === 'PUNCT' && prev.value === '.';
    if (t.type !== 'IDENT' || isMember) continue;

    // require('./...')
    if (t.value === 'require') {
      const p1 = tokens[idx + 1];
      const p2 = tokens[idx + 2];
      if (p1?.type === 'PUNCT' && p1.value === '(' && p2?.type === 'STRING') {
        pushIfRel(p2.value, p2.line);
      }
      continue;
    }

    // import(...) | import './...' | import ... from './...' (multi-line)
    if (t.value === 'import') {
      const next = tokens[idx + 1];
      if (!next) continue;
      if (next.type === 'PUNCT' && next.value === '(') {
        const arg = tokens[idx + 2];
        if (arg?.type === 'STRING') pushIfRel(arg.value, arg.line);
        continue;
      }
      if (next.type === 'STRING') {
        pushIfRel(next.value, next.line);
        continue;
      }
      if (next.type === 'PUNCT' && (next.value === '.' || next.value === ':')) continue; // import.meta or { import: ... }

      // Scan forward across multi-line clause until `from <STRING>` (stop on `=`, `;`, or next import/export)
      let braceDepth = 0;
      for (let j = idx + 1; j < tokens.length; j += 1) {
        const tj = tokens[j];
        if (tj.type === 'PUNCT' && tj.value === '{') braceDepth += 1;
        else if (tj.type === 'PUNCT' && tj.value === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (braceDepth === 0 && tj.type === 'PUNCT' && (tj.value === ';' || tj.value === '=')) break;
        else if (braceDepth === 0 && tj.type === 'IDENT' && (tj.value === 'import' || tj.value === 'export')) break;
        else if (braceDepth === 0 && tj.type === 'IDENT' && tj.value === 'from' && tokens[j + 1]?.type === 'STRING') {
          pushIfRel(tokens[j + 1].value, tokens[j + 1].line);
          idx = j + 1;
          break;
        }
      }
      continue;
    }

    // export { ... } from './...' | export * [as ns] from './...' | export type { ... } from './...'
    if (t.value === 'export') {
      let j = idx + 1;
      if (tokens[j]?.type === 'IDENT' && tokens[j].value === 'type') j += 1;
      const first = tokens[j];
      if (!first) continue;
      if (first.type === 'PUNCT' && (first.value === '{' || first.value === '*')) {
        let braceDepth = 0;
        for (let k = j; k < tokens.length; k += 1) {
          const tk = tokens[k];
          if (tk.type === 'PUNCT' && tk.value === '{') braceDepth += 1;
          else if (tk.type === 'PUNCT' && tk.value === '}') braceDepth = Math.max(0, braceDepth - 1);
          else if (braceDepth === 0 && tk.type === 'PUNCT' && tk.value === ';') break;
          else if (braceDepth === 0 && tk.type === 'IDENT' && (tk.value === 'import' || tk.value === 'export')) break;
          else if (braceDepth === 0 && tk.type === 'IDENT' && tk.value === 'from' && tokens[k + 1]?.type === 'STRING') {
            pushIfRel(tokens[k + 1].value, tokens[k + 1].line);
            idx = k + 1;
            break;
          }
          // Stop if export { a, b } without `from <STRING>` hits next token after closing brace
          if (
            braceDepth === 0 &&
            k > j &&
            first.value === '{' &&
            tokens[k - 1]?.type === 'PUNCT' &&
            tokens[k - 1]?.value === '}' &&
            !(tk.type === 'IDENT' && tk.value === 'from' && tokens[k + 1]?.type === 'STRING')
          ) {
            break;
          }
        }
      }
    }
  }

  return results;
}

function resolveRelativeImport(fromFile, spec, repoFileSet) {
  const baseDir = path.posix.dirname(fromFile);
  const joined = path.posix.normalize(baseDir === '.' ? spec : `${baseDir}/${spec}`);
  if (joined === '..' || joined.startsWith('../') || joined.startsWith('/')) return null;

  const candidates = joined === '.' ? [] : [joined];
  const exts = ['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts'];
  if (joined !== '.') {
    for (const ext of exts) candidates.push(`${joined}${ext}`);
  }
  const indexPrefix = joined === '.' ? 'index' : `${joined}/index`;
  for (const ext of exts) candidates.push(`${indexPrefix}${ext}`);

  // TypeScript ESM/CJS imports often write `.js`/`.mjs`/`.cjs` for `.ts`/`.tsx`/`.jsx`/`.mts`/`.cts` on disk
  if (joined.endsWith('.js')) {
    const stem = joined.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.jsx`, `${stem}.mts`, `${stem}.mjs`);
  } else if (joined.endsWith('.jsx')) {
    const stem = joined.slice(0, -4);
    candidates.push(`${stem}.tsx`, `${stem}.ts`);
  } else if (joined.endsWith('.mjs')) {
    const stem = joined.slice(0, -4);
    candidates.push(`${stem}.mts`, `${stem}.ts`);
  } else if (joined.endsWith('.cjs')) {
    const stem = joined.slice(0, -4);
    candidates.push(`${stem}.cts`, `${stem}.ts`);
  }

  for (const c of candidates) {
    if (repoFileSet.has(c)) return c;
  }
  return null;
}

/**
 * Statically validate a parsed `map` AST and compute its dependency DAG closures.
 */
export function checkMap(mapAst) {
  const diagnostics = [];
  const zoneMap = new Map();
  const beaconMap = new Map();

  if (!mapAst || mapAst.kind !== 'map' || typeof mapAst.name !== 'string' || !SAFE_IDENT_RE.test(mapAst.name) || !Array.isArray(mapAst.zones)) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', 'Expected a valid map declaration', mapAst?.loc ?? null));
    return { ok: false, diagnostics, compiledMap: null };
  }
  if (mapAst.beacons !== undefined && !Array.isArray(mapAst.beacons)) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', `Map "${mapAst.name}" beacons must be an array`, mapAst.loc));
    return { ok: false, diagnostics, compiledMap: null };
  }

  if (mapAst.zones.length === 0) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', `Map "${mapAst.name}" must declare at least 1 zone`, mapAst.loc));
  }

  const normalizedZones = [];
  for (const z of mapAst.zones) {
    if (!z || typeof z !== 'object' || typeof z.name !== 'string' || !SAFE_IDENT_RE.test(z.name)) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Map "${mapAst.name}" contains a malformed zone entry`, mapAst.loc));
      continue;
    }
    if (!Array.isArray(z.globs) || !z.globs.every((g) => typeof g === 'string')) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Zone "${z.name}" globs must be an array of strings`, z.loc ?? mapAst.loc));
      continue;
    }
    if (z.depends !== undefined && (!Array.isArray(z.depends) || !z.depends.every((d) => typeof d === 'string'))) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Zone "${z.name}" depends must be an array of strings`, z.loc ?? mapAst.loc));
      continue;
    }
    if (zoneMap.has(z.name)) {
      diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Duplicate zone "${z.name}" in map "${mapAst.name}"`, z.loc));
      continue;
    }
    if (!VALID_TIERS.has(z.tier)) {
      diagnostics.push(
        makeDiagnostic('E_SYNTAX', `Zone "${z.name}" has invalid tier "${z.tier}" (expected docs, internal, contract, or security)`, z.loc)
      );
    }
    if (!z.globs || z.globs.length === 0) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Zone "${z.name}" must declare at least 1 path glob`, z.loc));
    }
    const cleanGlobs = [];
    for (const g of z.globs ?? []) {
      if (isEmptyOrDotPath(g) || isUnsafeRepoPath(g)) {
        diagnostics.push(
          makeDiagnostic('E_LOCK_VIOLATION', `Zone "${z.name}" glob "${g}" is empty, bare ".", absolute, or escapes repository root`, z.loc)
        );
      } else {
        cleanGlobs.push(normalizePosix(g));
      }
    }
    const entry = {
      name: z.name,
      globs: [...new Set(cleanGlobs)],
      tier: z.tier,
      depends: [...new Set(z.depends ?? [])],
      restricted: Boolean(z.restricted),
      loc: z.loc,
    };
    zoneMap.set(z.name, entry);
    normalizedZones.push(entry);
  }

  // Validate zone depends references & check acyclic DAG
  for (const z of normalizedZones) {
    for (const dep of z.depends) {
      if (!zoneMap.has(dep)) {
        diagnostics.push(
          makeDiagnostic('E_UNKNOWN_REF', `Zone "${z.name}" depends on unknown zone "${dep}" in map "${mapAst.name}"`, z.loc)
        );
      } else if (dep === z.name) {
        diagnostics.push(
          makeDiagnostic('E_MAP_CYCLE', `Zone "${z.name}" cannot depend on itself in map "${mapAst.name}"`, z.loc)
        );
      }
    }
  }

  // Check static glob overlap between restricted and non-restricted zones
  for (let i = 0; i < normalizedZones.length; i += 1) {
    for (let j = i + 1; j < normalizedZones.length; j += 1) {
      const a = normalizedZones[i];
      const b = normalizedZones[j];
      if (a.restricted === b.restricted) continue;
      for (const ga of a.globs) {
        for (const gb of b.globs) {
          if (globsMayOverlap(ga, gb)) {
            diagnostics.push(
              makeDiagnostic(
                'E_LOCK_VIOLATION',
                `Restricted zone "${a.restricted ? a.name : b.name}" overlaps mutable zone "${a.restricted ? b.name : a.name}" (${ga} vs ${gb})`,
                a.loc
              )
            );
          }
        }
      }
    }
  }

  // Compute transitive upstream & downstream closures with DFS cycle detection
  const upstreamOf = new Map();
  const downstreamOf = new Map();
  for (const z of normalizedZones) downstreamOf.set(z.name, new Set([z.name]));

  const visiting = new Set();
  const cycleReported = new Set();
  function computeUpstream(name) {
    if (upstreamOf.has(name)) return upstreamOf.get(name);
    if (visiting.has(name)) {
      if (!cycleReported.has(name)) {
        cycleReported.add(name);
        diagnostics.push(
          makeDiagnostic('E_MAP_CYCLE', `Cyclic dependency detected in map "${mapAst.name}" involving zone "${name}"`, zoneMap.get(name)?.loc ?? mapAst.loc)
        );
      }
      return new Set();
    }
    visiting.add(name);
    const up = new Set();
    const z = zoneMap.get(name);
    if (z) {
      for (const dep of z.depends) {
        if (!zoneMap.has(dep) || dep === name) continue;
        up.add(dep);
        for (const t of computeUpstream(dep)) up.add(t);
      }
    }
    visiting.delete(name);
    upstreamOf.set(name, up);
    return up;
  }

  for (const z of normalizedZones) {
    const up = computeUpstream(z.name);
    for (const u of up) {
      downstreamOf.get(u)?.add(z.name);
    }
  }

  // Validate beacons
  const normalizedBeacons = [];
  for (const b of mapAst.beacons ?? []) {
    if (
      !b ||
      typeof b !== 'object' ||
      typeof b.name !== 'string' ||
      !SAFE_IDENT_RE.test(b.name) ||
      typeof b.kind !== 'string' ||
      !SAFE_IDENT_RE.test(b.kind)
    ) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Map "${mapAst.name}" contains a malformed beacon entry`, mapAst.loc));
      continue;
    }
    if (beaconMap.has(b.name)) {
      diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Duplicate beacon "${b.name}" in map "${mapAst.name}"`, b.loc));
      continue;
    }
    if (!Array.isArray(b.covers) || b.covers.length === 0 || !b.covers.every((zName) => typeof zName === 'string')) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Beacon "${b.name}" must cover at least 1 zone`, b.loc));
      continue;
    }
    for (const zName of b.covers) {
      if (!zoneMap.has(zName)) {
        diagnostics.push(
          makeDiagnostic('E_UNKNOWN_REF', `Beacon "${b.name}" covers unknown zone "${zName}" in map "${mapAst.name}"`, b.loc)
        );
      }
    }
    if (
      b.minKillRate !== null &&
      b.minKillRate !== undefined &&
      (typeof b.minKillRate !== 'number' || !Number.isFinite(b.minKillRate) || b.minKillRate <= 0 || b.minKillRate > 100)
    ) {
      diagnostics.push(
        makeDiagnostic('E_SYNTAX', `Beacon "${b.name}" min percentage must be a finite number in (0, 100] (got ${String(b.minKillRate)})`, b.loc)
      );
    }
    const entry = {
      name: b.name,
      kind: b.kind,
      covers: [...new Set(b.covers ?? [])],
      minKillRate: b.minKillRate ?? null,
    };
    beaconMap.set(b.name, entry);
    normalizedBeacons.push(entry);
  }

  const core = {
    name: mapAst.name,
    zones: normalizedZones.map((z) => ({
      name: z.name,
      globs: z.globs,
      tier: z.tier,
      depends: z.depends,
      restricted: z.restricted,
    })),
    beacons: normalizedBeacons,
    upstream: Object.fromEntries(normalizedZones.map((z) => [z.name, [...(upstreamOf.get(z.name) ?? [])].sort()])),
    downstream: Object.fromEntries(normalizedZones.map((z) => [z.name, [...(downstreamOf.get(z.name) ?? [])].sort()])),
  };

  const compiledMap = {
    ...core,
    mapHash: computeMapHash(core),
  };

  return {
    ok: diagnostics.length === 0,
    diagnostics,
    compiledMap,
  };
}

/**
 * Re-validate a serialized/embedded compiled map object through `checkMap` and
 * verify its canonical `mapHash`, `upstream`, and `downstream` closures match
 * exactly, preventing poisoned `ir.map` payloads from bypassing T3/T5/locks.
 */
export function verifyCompiledMap(compiledMap, loc = null) {
  if (
    !compiledMap ||
    typeof compiledMap !== 'object' ||
    Array.isArray(compiledMap) ||
    typeof compiledMap.name !== 'string' ||
    !Array.isArray(compiledMap.zones) ||
    !Array.isArray(compiledMap.beacons)
  ) {
    return {
      ok: false,
      diagnostics: [makeDiagnostic('E_IR_TAMPERED', 'Compiled IR embedded map has invalid structure', loc)],
      compiledMap: null,
    };
  }
  const checked = checkMap({
    kind: 'map',
    name: compiledMap.name,
    zones: compiledMap.zones,
    beacons: compiledMap.beacons,
    loc,
  });
  if (!checked.ok) {
    return { ok: false, diagnostics: checked.diagnostics, compiledMap: null };
  }
  const expected = checked.compiledMap;
  const tampered =
    compiledMap.mapHash !== expected.mapHash ||
    computeMapHash(compiledMap) !== expected.mapHash ||
    stableStringify(compiledMap.upstream) !== stableStringify(expected.upstream) ||
    stableStringify(compiledMap.downstream) !== stableStringify(expected.downstream);
  if (tampered) {
    return {
      ok: false,
      diagnostics: [
        makeDiagnostic(
          'E_IR_TAMPERED',
          `Compiled map "${compiledMap.name}" failed canonical hash/topology re-verification (expected ${expected.mapHash.slice(0, 12)}, got ${String(compiledMap.mapHash).slice(0, 12)})`,
          loc
        ),
      ],
      compiledMap: null,
    };
  }
  return { ok: true, diagnostics: [], compiledMap: expected };
}

/**
 * Ground a compiled map against real files & imports on disk in `repoRoot`.
 * Detects undeclared cross-zone import dependencies (E_MAP_DRIFT) and optionally
 * empty zones (E_MAP_EMPTY_ZONE when `strict: true`).
 */
export function groundMapToRepo(compiledMap, repoRoot, { strict = false } = {}) {
  const diagnostics = [];
  const absRoot = path.resolve(repoRoot);
  const repoFiles = listRepoFiles(absRoot);
  const repoFileSet = new Set(repoFiles);

  const zoneFiles = new Map(compiledMap.zones.map((z) => [z.name, []]));
  const fileZones = new Map();

  for (const rel of repoFiles) {
    const matched = [];
    for (const z of compiledMap.zones) {
      if (z.globs.some((g) => matchGlob(g, rel))) {
        zoneFiles.get(z.name).push(rel);
        matched.push(z.name);
      }
    }
    if (matched.length > 0) fileZones.set(rel, matched);
  }

  const emptyZones = [];
  for (const z of compiledMap.zones) {
    if ((zoneFiles.get(z.name)?.length ?? 0) === 0) {
      emptyZones.push(z.name);
      if (strict) {
        diagnostics.push(
          makeDiagnostic(
            'E_MAP_EMPTY_ZONE',
            `Map "${compiledMap.name}" zone "${z.name}" (${z.globs.join(', ')}) matches 0 files on disk in ${absRoot}`,
            null,
            { zone: z.name }
          )
        );
      }
    }
  }

  // Parse real relative imports across matched source files to detect undeclared zone dependencies
  const observedEdges = [];
  const undeclaredEdges = [];
  const seenObserved = new Set();
  const seenUndeclared = new Set();

  for (const [rel, srcZones] of fileZones.entries()) {
    if (!CODE_FILE_RE.test(rel)) continue;
    let src;
    try {
      src = fs.readFileSync(path.join(absRoot, rel), 'utf8');
    } catch {
      continue;
    }
    const imports = extractRelativeImports(src);
    for (const imp of imports) {
      const targetFile = resolveRelativeImport(rel, imp.spec, repoFileSet);
      if (!targetFile) continue;
      const dstZones = fileZones.get(targetFile);
      if (!dstZones || dstZones.length === 0) continue;

      for (const sz of srcZones) {
        const declaredUp = new Set(compiledMap.upstream[sz] ?? []);
        for (const dz of dstZones) {
          if (sz === dz) continue;
          const edgeKey = `${sz}->${dz}`;
          if (!seenObserved.has(edgeKey)) {
            seenObserved.add(edgeKey);
            observedEdges.push({ fromZone: sz, toZone: dz, fromFile: rel, toFile: targetFile, line: imp.line });
          }
          if (!declaredUp.has(dz)) {
            const driftKey = `${sz}->${dz}:${rel}:${imp.line}`;
            if (!seenUndeclared.has(driftKey)) {
              seenUndeclared.add(driftKey);
              undeclaredEdges.push({ fromZone: sz, toZone: dz, fromFile: rel, toFile: targetFile, line: imp.line });
              diagnostics.push(
                makeDiagnostic(
                  'E_MAP_DRIFT',
                  `Undeclared map dependency: zone "${sz}" (${rel}:${imp.line}) imports zone "${dz}" (${targetFile}), but "${sz}" does not declare "depends [${dz}]"`,
                  { file: path.join(absRoot, rel), line: imp.line, col: 1 },
                  { fromZone: sz, toZone: dz, fromFile: rel, toFile: targetFile }
                )
              );
            }
          }
        }
      }
    }
  }

  return {
    ok: diagnostics.length === 0,
    diagnostics,
    repoRoot: absRoot,
    matchedFileCount: fileZones.size,
    zoneFileCounts: Object.fromEntries([...zoneFiles.entries()].map(([k, v]) => [k, v.length])),
    emptyZones,
    observedEdges,
    undeclaredEdges,
  };
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FbwError, makeDiagnostic } from './errors.ts';
import { globsMayOverlap, isEmptyOrDotPath, isUnsafeRepoPath, listRepoFiles, matchGlob, normalizePosix } from './globs.ts';
import type {
  CheckMapResult,
  CompiledMap,
  CompiledMapBeacon,
  CompiledMapCore,
  CompiledMapZone,
  Diagnostic,
  GroundMapOptions,
  MapGroundingResult,
  MapSyncApplyResult,
  MapSyncReport,
  MapSyncSuggestion,
  ObservedZoneEdge,
  RelativeImport,
  SourceLoc,
  UnusedDeclaredEdge,
  VerifyCompiledMapResult,
  ZoneTier,
} from './types.ts';

const VALID_TIERS = new Set<string>(['docs', 'internal', 'contract', 'security']);
const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const JS_TS_FILE_RE = /\.(?:m?js|cjs|tsx?|jsx?|mts|cts)$/i;
const CODE_FILE_RE = /\.(?:m?js|cjs|tsx?|jsx?|mts|cts|py|go|rs)$/i;

export function isSupportedCodeFile(relPath: string): boolean {
  return CODE_FILE_RE.test(relPath);
}

type JsTokenType =
  | 'NUMBER'
  | 'STRING'
  | 'TEMPLATE'
  | 'REGEX'
  | 'POSTFIX_BANG'
  | 'IDENT'
  | 'PUNCT'
  | 'TEMPLATE_OPEN'
  | 'TEMPLATE_CLOSE';

interface JsToken {
  readonly type: JsTokenType;
  readonly value: string;
  readonly line: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isZoneTier(v: unknown): v is ZoneTier {
  return typeof v === 'string' && VALID_TIERS.has(v);
}

function asSourceLoc(v: unknown): SourceLoc | null {
  if (!isRecord(v)) return null;
  const file = v['file'];
  const line = v['line'];
  const col = v['col'];
  if ((file === null || typeof file === 'string') && typeof line === 'number' && typeof col === 'number') {
    return { file, line, col };
  }
  return null;
}

function stableStringify(obj: unknown): string {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return `[${obj.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  }
  if (!isRecord(obj)) return JSON.stringify(obj);
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function computeMapHash(compiledMap: CompiledMapCore | CompiledMap): string {
  const core: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(compiledMap)) {
    if (k !== 'mapHash') core[k] = v;
  }
  return crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
}

const REGEX_PREV_KEYWORDS = new Set<string>([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'await',
  'yield',
  'else',
  'do',
]);
const REGEX_PREV_PUNCTS = new Set<string>([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '!',
  '&',
  '|',
  '?',
  '+',
  '-',
  '*',
  '%',
  '^',
  '~',
  '>',
  '=>',
]);

/**
 * Tokenize JS/TS source across multiple lines while stripping comments and
 * isolating string/template/regex literals so comment/string contents never
 * produce false imports and multi-line imports/exports are captured accurately.
 */
function tokenizeJsForImports(src: string): JsToken[] {
  const tokens: JsToken[] = [];
  let i = 0;
  let line = 1;

  const prevEndsExpression = (): boolean => {
    const prev = tokens.at(-1);
    if (!prev) return false;
    if (
      prev.type === 'NUMBER' ||
      prev.type === 'STRING' ||
      prev.type === 'TEMPLATE' ||
      prev.type === 'REGEX' ||
      prev.type === 'POSTFIX_BANG'
    ) {
      return true;
    }
    if (prev.type === 'IDENT') return !REGEX_PREV_KEYWORDS.has(prev.value);
    if (prev.type === 'PUNCT') return prev.value === ')' || prev.value === ']' || prev.value === '}';
    return false;
  };

  const prevCanPrecedeRegex = (): boolean => {
    const prev = tokens.at(-1);
    if (!prev) return true;
    if (prev.type === 'PUNCT') return REGEX_PREV_PUNCTS.has(prev.value);
    if (prev.type === 'IDENT') return REGEX_PREV_KEYWORDS.has(prev.value);
    if (prev.type === 'TEMPLATE_OPEN') return true;
    return false;
  };

  function scanTokens(stopAtClosingBrace = false): void {
    let braceDepth = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === undefined) break;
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
          const cur = src[i];
          if (cur === '\\') {
            if (src[i + 1] === '\n') break;
            i += 2;
            continue;
          }
          if (cur === '[') inClass = true;
          else if (cur === ']') inClass = false;
          else if (!inClass && cur === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
            // Stop without consuming `/` so real `//` or `/*` comment delimiters stay intact
            break;
          } else if (cur === '/' && !inClass) {
            i += 1;
            while (i < src.length) {
              const flagCh = src[i];
              if (flagCh === undefined || !/[a-z]/i.test(flagCh)) break;
              i += 1;
            }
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
          if (c === undefined || c === '\n') {
            // Unescaped newline ends malformed/JSX-apostrophe string safely without swallowing next line
            break;
          }
          if (c === '\\') {
            if (src[i + 1] === '\n') line += 1;
            else if (src[i + 1] === '\r' && src[i + 2] === '\n') {
              line += 1;
              i += 3;
              continue;
            } else {
              val += src[i + 1] ?? '';
            }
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
          if (c === undefined) break;
          if (c === '\\') {
            if (src[i + 1] === '\n') line += 1;
            else if (src[i + 1] === '\r' && src[i + 2] === '\n') {
              line += 1;
              i += 3;
              continue;
            } else {
              val += src[i + 1] ?? '';
            }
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
        while (end < src.length) {
          const numCh = src[end];
          if (numCh === undefined || !/[0-9a-zA-Z_.]/.test(numCh)) break;
          end += 1;
        }
        tokens.push({ type: 'NUMBER', value: src.slice(i, end), line: startLine });
        i = end;
        continue;
      }

      // Identifier / keyword
      if (/[A-Za-z_$]/.test(ch)) {
        const startLine = line;
        let end = i + 1;
        while (end < src.length) {
          const idCh = src[end];
          if (idCh === undefined || !/[A-Za-z0-9_$]/.test(idCh)) break;
          end += 1;
        }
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
export function extractRelativeImports(source: string): RelativeImport[] {
  const tokens = tokenizeJsForImports(source);
  const results: RelativeImport[] = [];
  const pushIfRel = (spec: string, line: number): void => {
    if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) {
      results.push({ spec, line });
    }
  };

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const t = tokens[idx];
    if (!t) continue;
    const prev = idx > 0 ? tokens[idx - 1] : undefined;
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
        if (!tj) break;
        if (tj.type === 'PUNCT' && tj.value === '{') braceDepth += 1;
        else if (tj.type === 'PUNCT' && tj.value === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (braceDepth === 0 && tj.type === 'PUNCT' && (tj.value === ';' || tj.value === '=')) break;
        else if (braceDepth === 0 && tj.type === 'IDENT' && (tj.value === 'import' || tj.value === 'export')) break;
        else if (braceDepth === 0 && tj.type === 'IDENT' && tj.value === 'from') {
          const specTok = tokens[j + 1];
          if (specTok?.type === 'STRING') {
            pushIfRel(specTok.value, specTok.line);
            idx = j + 1;
            break;
          }
        }
      }
      continue;
    }

    // export { ... } from './...' | export * [as ns] from './...' | export type { ... } from './...'
    if (t.value === 'export') {
      let j = idx + 1;
      const maybeType = tokens[j];
      if (maybeType?.type === 'IDENT' && maybeType.value === 'type') j += 1;
      const first = tokens[j];
      if (!first) continue;
      if (first.type === 'PUNCT' && (first.value === '{' || first.value === '*')) {
        let braceDepth = 0;
        for (let k = j; k < tokens.length; k += 1) {
          const tk = tokens[k];
          if (!tk) break;
          if (tk.type === 'PUNCT' && tk.value === '{') braceDepth += 1;
          else if (tk.type === 'PUNCT' && tk.value === '}') braceDepth = Math.max(0, braceDepth - 1);
          else if (braceDepth === 0 && tk.type === 'PUNCT' && tk.value === ';') break;
          else if (braceDepth === 0 && tk.type === 'IDENT' && (tk.value === 'import' || tk.value === 'export')) break;
          else if (braceDepth === 0 && tk.type === 'IDENT' && tk.value === 'from') {
            const specTok = tokens[k + 1];
            if (specTok?.type === 'STRING') {
              pushIfRel(specTok.value, specTok.line);
              idx = k + 1;
              break;
            }
          }
          // Stop if export { a, b } without `from <STRING>` hits next token after closing brace
          const prevTok = tokens[k - 1];
          const nextTok = tokens[k + 1];
          if (
            braceDepth === 0 &&
            k > j &&
            first.value === '{' &&
            prevTok?.type === 'PUNCT' &&
            prevTok.value === '}' &&
            !(tk.type === 'IDENT' && tk.value === 'from' && nextTok?.type === 'STRING')
          ) {
            break;
          }
        }
      }
    }
  }

  return results;
}

function resolveRelativeImport(fromFile: string, spec: string, repoFileSet: ReadonlySet<string>): string | null {
  const baseDir = path.posix.dirname(fromFile);
  const joined = path.posix.normalize(baseDir === '.' ? spec : `${baseDir}/${spec}`);
  if (joined === '..' || joined.startsWith('../') || joined.startsWith('/')) return null;

  const candidates: string[] = joined === '.' ? [] : [joined];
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

/** Read Go module path from `<repoRoot>/go.mod`, if present. */
export function readGoModulePath(repoRoot: string): string | null {
  const goModPath = path.join(repoRoot, 'go.mod');
  if (!fs.existsSync(goModPath)) return null;
  try {
    const raw = fs
      .readFileSync(goModPath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.replace(/\/\/.*$/, ''))
      .join('\n');
    const m = raw.match(/^\s*module\s+(?:"([^"]+)"|([^\s]+))/m);
    return (m?.[1] ?? m?.[2])?.trim() ?? null;
  } catch {
    return null;
  }
}

function stripPythonCommentsAndDocstrings(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === '#' || (ch === '/' && source[i + 1] === '/')) {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    // Check optional Python string prefixes (r, u, b, f, rb, fr, etc.)
    let prefixLen = 0;
    let isRaw = false;
    if (ch && /[rRuUbBfF]/.test(ch)) {
      if (source[i + 1] === '"' || source[i + 1] === "'") {
        prefixLen = 1;
        isRaw = ch === 'r' || ch === 'R';
      } else if (source[i + 1] && /[rRuUbBfF]/.test(source[i + 1]!) && (source[i + 2] === '"' || source[i + 2] === "'")) {
        prefixLen = 2;
        isRaw = ch === 'r' || ch === 'R' || source[i + 1] === 'r' || source[i + 1] === 'R';
      }
    }
    const qPos = i + prefixLen;
    const q = source[qPos];
    if ((q === '"' || q === "'") && source[qPos + 1] === q && source[qPos + 2] === q) {
      i = qPos + 3;
      while (i < n) {
        if (!isRaw && source[i] === '\\' && i + 1 < n) {
          if (source[i + 1] === '\n') out += '\n';
          i += 2;
        } else if (isRaw && source[i] === '\\' && (source[i + 1] === '\\' || source[i + 1] === q)) {
          i += 2;
        } else if (source[i] === q && source[i + 1] === q && source[i + 2] === q) {
          i += 3;
          break;
        } else {
          if (source[i] === '\n') out += '\n';
          i += 1;
        }
      }
      continue;
    }
    if (q === '"' || q === "'") {
      i = qPos + 1;
      while (i < n && source[i] !== '\n') {
        if (source[i] === '\\' && i + 1 < n) {
          i += 2;
        } else if (source[i] === q) {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// Token-aware Go import spec extractor: ignores comments (non-nested /* */, //),
// rune literals, and non-import raw/interpreted strings (e.g. `const tpl = `...``),
// and extracts every quoted or backtick import spec inside top-level `import` declarations.
function extractGoImportSpecs(source: string): { readonly spec: string; readonly line: number }[] {
  type GoTok =
    | { readonly kind: 'IDENT'; readonly value: string; readonly line: number }
    | { readonly kind: 'STRING'; readonly value: string; readonly line: number }
    | { readonly kind: 'PUNCT'; readonly value: string; readonly line: number };

  const tokens: GoTok[] = [];
  let i = 0;
  let line = 1;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    if (ch === undefined) break;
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
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    // Non-nested Go block comment
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2;
          break;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      continue;
    }
    // Rune literal ('"', '\'', '\\', '\u0022')
    if (ch === "'") {
      i += 1;
      while (i < n && source[i] !== '\n') {
        if (source[i] === '\\' && i + 1 < n) {
          i += 2;
        } else if (source[i] === "'") {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    // Double-quoted interpreted string
    if (ch === '"') {
      const startLine = line;
      i += 1;
      let val = '';
      while (i < n && source[i] !== '\n') {
        const c = source[i];
        if (c === '\\' && i + 1 < n) {
          val += source[i + 1] ?? '';
          i += 2;
        } else if (c === '"') {
          i += 1;
          break;
        } else {
          val += c ?? '';
          i += 1;
        }
      }
      tokens.push({ kind: 'STRING', value: val, line: startLine });
      continue;
    }
    // Raw backtick string (multi-line, no backslash escapes)
    if (ch === '`') {
      const startLine = line;
      i += 1;
      let val = '';
      while (i < n) {
        const c = source[i];
        if (c === '`') {
          i += 1;
          break;
        }
        if (c === '\n') line += 1;
        val += c ?? '';
        i += 1;
      }
      tokens.push({ kind: 'STRING', value: val, line: startLine });
      continue;
    }
    // Identifier / keyword
    if (/[A-Za-z_]/.test(ch)) {
      const startLine = line;
      let end = i + 1;
      while (end < n && /[A-Za-z0-9_]/.test(source[end] ?? '')) end += 1;
      tokens.push({ kind: 'IDENT', value: source.slice(i, end), line: startLine });
      i = end;
      continue;
    }
    tokens.push({ kind: 'PUNCT', value: ch, line });
    i += 1;
  }

  const specs: { readonly spec: string; readonly line: number }[] = [];
  let braceDepth = 0;
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const t = tokens[idx];
    if (!t) continue;
    if (t.kind === 'PUNCT') {
      if (t.value === '{') braceDepth += 1;
      else if (t.value === '}') braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (braceDepth !== 0 || t.kind !== 'IDENT' || t.value !== 'import') continue;
    const prev = idx > 0 ? tokens[idx - 1] : undefined;
    if (prev && ((prev.kind === 'PUNCT' && (prev.value === '.' || prev.value === ':')) || (prev.kind === 'IDENT' && (prev.value === 'func' || prev.value === 'var' || prev.value === 'const' || prev.value === 'type')))) {
      continue;
    }
    const next = tokens[idx + 1];
    if (!next) continue;
    if (next.kind === 'PUNCT' && next.value === '(') {
      let j = idx + 2;
      while (j < tokens.length) {
        const tj = tokens[j];
        if (!tj) break;
        if (tj.kind === 'PUNCT' && tj.value === ')') break;
        if (tj.kind === 'STRING') specs.push({ spec: tj.value, line: tj.line });
        j += 1;
      }
      idx = j;
      continue;
    }
    if (next.kind === 'STRING') {
      specs.push({ spec: next.value, line: next.line });
      idx += 1;
      continue;
    }
    const afterNext = tokens[idx + 2];
    if (
      afterNext?.kind === 'STRING' &&
      ((next.kind === 'IDENT') || (next.kind === 'PUNCT' && next.value === '.'))
    ) {
      specs.push({ spec: afterNext.value, line: afterNext.line });
      idx += 2;
    }
  }
  return specs;
}

// Rust comment & string stripper: nested block comments, line comments, raw strings (r#"..."#), regular strings, and char literals (preserving lifetimes like 'a).
function stripRustComments(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    // Raw strings: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (
      (ch === 'r' || ((ch === 'b' || ch === 'c') && source[i + 1] === 'r')) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]!))
    ) {
      const rPos = ch === 'r' ? i : i + 1;
      let hashes = 0;
      let j = rPos + 1;
      while (j < n && source[j] === '#') {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        out += ' ';
        i = j + 1;
        while (i < n) {
          if (source[i] === '\n') out += '\n';
          if (source[i] === '"') {
            let k = 0;
            while (k < hashes && source[i + 1 + k] === '#') k += 1;
            if (k === hashes) {
              i += 1 + hashes;
              break;
            }
          }
          i += 1;
        }
        continue;
      }
    }
    // Regular string literal (and b"..." / c"..." strings)
    if (ch === '"') {
      out += ' ';
      i += 1;
      while (i < n) {
        const c = source[i];
        if (c === '\n') out += '\n';
        if (c === '\\' && i + 1 < n) {
          if (source[i + 1] === '\n') out += '\n';
          i += 2;
        } else if (c === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    // Char / byte literal ('"', '\'', '\u{...}', 'x') without misparsing Rust lifetimes ('a, 'static)
    if (ch === "'") {
      if (source[i + 1] === '\\') {
        out += ' ';
        i += 2;
        // Consume the escaped character itself (e.g. `'` in `'\''` or `\` in `'\\'`) before scanning for closing `'`
        if (i < n && source[i] !== '\n') i += 1;
        while (i < n && source[i] !== '\n') {
          if (source[i] === "'") {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (i + 2 < n && source[i + 1] !== '\n' && source[i + 1] !== "'" && source[i + 2] === "'") {
        out += ' ';
        i += 3;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    // Rust block comments support arbitrary nesting
    if (ch === '/' && source[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          if (source[i] === '\n') out += '\n';
          i += 1;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function collectPythonLogicalLines(cleaned: string): { readonly text: string; readonly line: number }[] {
  const rawLines = cleaned.split('\n');
  const logical: { readonly text: string; readonly line: number }[] = [];
  let i = 0;
  while (i < rawLines.length) {
    const startLine = i + 1;
    let buf = rawLines[i] ?? '';
    let parenDepth = 0;
    const countParens = (s: string): number => {
      let d = 0;
      for (const ch of s) {
        if (ch === '(') d += 1;
        else if (ch === ')') d -= 1;
      }
      return d;
    };
    parenDepth += countParens(buf);
    while (i + 1 < rawLines.length && (parenDepth > 0 || buf.trimEnd().endsWith('\\'))) {
      if (buf.trimEnd().endsWith('\\')) {
        buf = `${buf.trimEnd().slice(0, -1)} `;
      } else {
        buf += ' ';
      }
      i += 1;
      const nextLine = rawLines[i] ?? '';
      parenDepth += countParens(nextLine);
      buf += nextLine;
    }
    logical.push({ text: buf, line: startLine });
    i += 1;
  }
  return logical;
}

function resolvePythonImports(
  fromFile: string,
  source: string,
  repoFileSet: ReadonlySet<string>
): { readonly targetFile: string; readonly line: number }[] {
  const cleaned = stripPythonCommentsAndDocstrings(source);
  const logicalLines = collectPythonLogicalLines(cleaned);
  const found: { readonly targetFile: string; readonly line: number }[] = [];
  const seen = new Set<string>();
  const fromDir = path.posix.dirname(fromFile);

  const tryPyModule = (modRelPath: string, line: number): boolean => {
    const clean = normalizePosix(modRelPath);
    if (!clean || clean === '..' || clean.startsWith('../') || clean.startsWith('/')) return false;
    const cands = [`${clean}.py`, `${clean}/__init__.py`];
    for (const c of cands) {
      if (repoFileSet.has(c) && c !== fromFile) {
        const key = `${c}:${line}`;
        if (!seen.has(key)) {
          seen.add(key);
          found.push({ targetFile: c, line });
        }
        return true;
      }
    }
    return false;
  };

  const extractImportedSyms = (importedClause: string): string[] => {
    const cleanedClause = importedClause.replace(/[()]/g, '');
    const syms: string[] = [];
    for (const item of cleanedClause.split(',')) {
      const sym = item.trim().split(/\s+as\s+/)[0]?.trim() ?? '';
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(sym)) syms.push(sym);
    }
    return syms;
  };

  for (const { text: rawLogicalLine, line: lineNum } of logicalLines) {
    for (const line of rawLogicalLine.split(';')) {
      const fromRelMatch = line.match(/^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+(.+)$/);
      if (fromRelMatch) {
        const dots = fromRelMatch[1] ?? '.';
        const mod = fromRelMatch[2] ?? '';
        const imported = fromRelMatch[3] ?? '';
        let baseDir = fromDir === '.' ? '' : fromDir;
        for (let d = 1; d < dots.length; d += 1) {
          baseDir = baseDir ? path.posix.dirname(baseDir) : '..';
          if (baseDir === '.') baseDir = '';
        }
        const modPath = mod
          ? baseDir
            ? `${baseDir}/${mod.split('.').filter(Boolean).join('/')}`
            : mod.split('.').filter(Boolean).join('/')
          : baseDir;
        if (mod) {
          tryPyModule(modPath, lineNum);
        }
        const syms = extractImportedSyms(imported);
        let anyUnresolvedSym = imported.includes('*') || syms.length === 0;
        for (const sym of syms) {
          const hit = tryPyModule(modPath ? `${modPath}/${sym}` : sym, lineNum);
          if (!hit) anyUnresolvedSym = true;
        }
        // Bare relative imports (`from .. import SYM` / `from .. import *`) resolve `<modPath>/__init__.py`
        if (!mod && modPath && anyUnresolvedSym) {
          tryPyModule(modPath, lineNum);
        }
        continue;
      }

      const absFrom = line.match(/^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$/);
      if (absFrom?.[1] && absFrom[2]) {
        const modRel = absFrom[1].split('.').join('/');
        tryPyModule(modRel, lineNum);
        tryPyModule(`src/${modRel}`, lineNum);
        // Also resolve submodules (`from pkg import sub` -> `pkg/sub.py`, `src/pkg/sub.py`)
        for (const sym of extractImportedSyms(absFrom[2])) {
          tryPyModule(`${modRel}/${sym}`, lineNum);
          tryPyModule(`src/${modRel}/${sym}`, lineNum);
        }
        continue;
      }

      const impMatch = line.match(/^\s*import\s+(.+)$/);
      if (impMatch?.[1]) {
        for (const item of impMatch[1].split(',')) {
          const mod = item.trim().split(/\s+as\s+/)[0]?.trim() ?? '';
          if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(mod)) {
            const modRel = mod.split('.').join('/');
            tryPyModule(modRel, lineNum);
            tryPyModule(`src/${modRel}`, lineNum);
          }
        }
      }
    }
  }
  return found;
}

function resolveGoImports(
  fromFile: string,
  source: string,
  repoFileSet: ReadonlySet<string>,
  goModulePrefix: string | null
): { readonly targetFile: string; readonly line: number }[] {
  if (!goModulePrefix) return [];
  const found: { readonly targetFile: string; readonly line: number }[] = [];
  const seen = new Set<string>();
  const cleanMod = goModulePrefix.replace(/\/+$/, '');
  const prefix = `${cleanMod}/`;
  const sortedGoFiles = [...repoFileSet].filter((f) => f.endsWith('.go')).sort();

  const resolvePkg = (spec: string, line: number): void => {
    let matches: string[] = [];
    if (spec === cleanMod) {
      // Root module package import -> top-level `.go` files
      const nonTest = sortedGoFiles.filter((f) => !f.includes('/') && !f.endsWith('_test.go') && f !== fromFile);
      matches = nonTest.length > 0 ? nonTest : sortedGoFiles.filter((f) => !f.includes('/') && f !== fromFile);
    } else if (spec.startsWith(prefix)) {
      const subDir = normalizePosix(spec.slice(prefix.length));
      if (!subDir || subDir.startsWith('..')) return;
      const pkgPrefix = `${subDir}/`;
      const nonTest = sortedGoFiles.filter(
        (f) => f.startsWith(pkgPrefix) && !f.slice(pkgPrefix.length).includes('/') && !f.endsWith('_test.go') && f !== fromFile
      );
      matches =
        nonTest.length > 0
          ? nonTest
          : sortedGoFiles.filter((f) => f.startsWith(pkgPrefix) && !f.slice(pkgPrefix.length).includes('/') && f !== fromFile);
    }
    for (const m of matches) {
      const key = `${m}:${line}`;
      if (!seen.has(key)) {
        seen.add(key);
        found.push({ targetFile: m, line });
      }
    }
  };

  for (const { spec, line } of extractGoImportSpecs(source)) {
    resolvePkg(spec, line);
  }
  return found;
}

function findRustCrateSrcDir(fromFile: string): string {
  const parts = normalizePosix(fromFile).split('/');
  for (let idx = parts.length - 2; idx >= 0; idx -= 1) {
    if (parts[idx] === 'src') {
      return parts.slice(0, idx + 1).join('/');
    }
  }
  return '';
}

function splitTopLevelCommas(input: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      out.push(input.slice(start, i));
      start = i + 1;
    }
  }
  out.push(input.slice(start));
  return out;
}

function expandRustUseTree(prefixSegs: readonly string[], treeRaw: string): string[][] {
  const tree = treeRaw.trim();
  if (!tree) return [];
  const braceStart = tree.indexOf('{');
  if (braceStart !== -1) {
    // Locate matching closing brace
    let depth = 0;
    let braceEnd = -1;
    for (let i = braceStart; i < tree.length; i += 1) {
      if (tree[i] === '{') depth += 1;
      else if (tree[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          braceEnd = i;
          break;
        }
      }
    }
    const head = tree.slice(0, braceStart).replace(/::+$/, '').trim();
    const headSegs = head ? head.split('::').map((s) => s.trim()).filter(Boolean) : [];
    const inner = braceEnd !== -1 ? tree.slice(braceStart + 1, braceEnd) : tree.slice(braceStart + 1);
    const results: string[][] = [];
    for (const rawItem of splitTopLevelCommas(inner)) {
      const item = rawItem.trim();
      if (!item) continue;
      if (item === '*' || item === 'self' || /^self\s+as\s+/.test(item)) {
        results.push([...prefixSegs, ...headSegs]);
        continue;
      }
      results.push(...expandRustUseTree([...prefixSegs, ...headSegs], item));
    }
    return results;
  }
  const clean = tree.split(/\s+as\s+/)[0]?.trim() ?? '';
  if (!clean) return [];
  const segs = clean.split('::').map((s) => s.trim()).filter((s) => s.length > 0 && s !== '*');
  if (segs.length === 0) {
    return clean === '*' || clean.endsWith('::*') || prefixSegs.length > 0 ? [[...prefixSegs]] : [];
  }
  if (segs.length === 1 && segs[0] === 'self') return [[...prefixSegs]];
  return [[...prefixSegs, ...segs]];
}

function resolveRustImports(
  fromFile: string,
  source: string,
  repoFileSet: ReadonlySet<string>
): { readonly targetFile: string; readonly line: number }[] {
  const cleaned = stripRustComments(source);
  const found: { readonly targetFile: string; readonly line: number }[] = [];
  const seen = new Set<string>();
  const fromDir = path.posix.dirname(fromFile);
  const stem = path.posix.basename(fromFile, '.rs');
  const crateSrcDir = findRustCrateSrcDir(fromFile);

  const pushTarget = (targetFile: string, line: number): void => {
    if (targetFile === fromFile) return;
    const key = `${targetFile}:${line}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ targetFile, line });
    }
  };

  const tryRustMod = (
    baseDir: string,
    segments: readonly string[],
    line: number,
    allowRootFallback = true
  ): void => {
    for (let len = segments.length; len >= 1; len -= 1) {
      const sub = segments.slice(0, len).join('/');
      const rel = normalizePosix(baseDir ? `${baseDir}/${sub}` : sub);
      if (!rel || rel.startsWith('..')) continue;
      for (const cand of [`${rel}.rs`, `${rel}/mod.rs`]) {
        if (repoFileSet.has(cand) && cand !== fromFile) {
          pushTarget(cand, line);
          return;
        }
      }
    }
    // Fallback to crate/parent root mod.rs, lib.rs, or main.rs when referencing items defined directly in that root
    if (allowRootFallback && baseDir) {
      for (const cand of [`${baseDir}/mod.rs`, `${baseDir}/lib.rs`, `${baseDir}/main.rs`]) {
        if (repoFileSet.has(cand) && cand !== fromFile) {
          pushTarget(cand, line);
          return;
        }
      }
    }
  };

  const isDirMod = stem === 'mod' || stem === 'lib' || stem === 'main';

  // Compute inline `mod <ident> { ... }` nesting depth at any offset in `cleaned`
  const inlineModDepthAt = (targetOffset: number): number => {
    const stack: boolean[] = [];
    let depth = 0;
    for (let i = 0; i < targetOffset && i < cleaned.length; i += 1) {
      const ch = cleaned[i];
      if (ch === '{') {
        const before = cleaned.slice(Math.max(0, i - 120), i);
        const isInlineMod = /(?:^|[;{}\n\]])\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*$/.test(before);
        stack.push(isInlineMod);
        if (isInlineMod) depth += 1;
      } else if (ch === '}') {
        const wasMod = stack.pop();
        if (wasMod) depth = Math.max(0, depth - 1);
      }
    }
    return depth;
  };

  const resolveExpandedPath = (
    rootKind: string,
    segs: readonly string[],
    line: number,
    inlineModDepth: number
  ): void => {
    if (rootKind === 'crate') {
      tryRustMod(crateSrcDir, segs, line, true);
      return;
    }
    if (rootKind === 'self') {
      // Inside an inline `mod tests { use self::...; }`, `self` stays inside the inline module
      if (inlineModDepth > 0) return;
      const cur = fromDir === '.' ? '' : fromDir;
      // In Rust, `self::x` inside `foo.rs` resolves ONLY inside `foo/` (never sibling `cur/` or `cur/mod.rs`)
      if (isDirMod) {
        tryRustMod(cur, segs, line, false);
      } else {
        tryRustMod(cur ? `${cur}/${stem}` : stem, segs, line, false);
      }
      return;
    }
    // `super`: count chained `super` segments (including the leading `super`)
    let superCount = 1;
    let idx = 0;
    while (idx < segs.length && segs[idx] === 'super') {
      superCount += 1;
      idx += 1;
    }
    const remaining = segs.slice(idx);
    // Subtract inline `mod <ident> { ... }` depth so `mod tests { use super::*; }` stays in the current file!
    if (superCount < inlineModDepth) return;
    if (superCount === inlineModDepth) {
      if (remaining.length === 0) return;
      const cur = fromDir === '.' ? '' : fromDir;
      if (isDirMod) {
        tryRustMod(cur, remaining, line, false);
      } else {
        tryRustMod(cur ? `${cur}/${stem}` : stem, remaining, line, false);
      }
      return;
    }
    const effectiveSuper = superCount - inlineModDepth;
    let dir = fromDir === '.' ? '' : fromDir;
    // For foo.rs, 1st external super stays in fromDir; for mod.rs, 1st external super steps up once
    const stepsUp = isDirMod ? effectiveSuper : Math.max(0, effectiveSuper - 1);
    for (let s = 0; s < stepsUp; s += 1) {
      if (!dir) {
        dir = '..';
        break;
      }
      dir = path.posix.dirname(dir);
      if (dir === '.') dir = '';
    }
    if (dir === '..' || dir.startsWith('../')) return;
    tryRustMod(dir, remaining, line, true);
  };

  // Precompute line numbers by offset
  const lineAtOffset = (offset: number): number => {
    let line = 1;
    for (let i = 0; i < offset && i < cleaned.length; i += 1) {
      if (cleaned[i] === '\n') line += 1;
    }
    return line;
  };

  // 1. `mod foo;` declarations (also matching same-line `#[attr] mod foo;`)
  const modRe = /(?:^|(?<=[;{}\n\]]))\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g;
  for (let m = modRe.exec(cleaned); m !== null; m = modRe.exec(cleaned)) {
    const modName = m[1];
    if (!modName) continue;
    const modOffset = m.index + Math.max(0, m[0].indexOf('mod'));
    const lineNum = lineAtOffset(modOffset);
    const base = fromDir === '.' ? '' : fromDir;
    // In Rust, `mod foo;` inside `sub.rs` resolves ONLY under `sub/foo.rs` or `sub/foo/mod.rs`
    if (isDirMod) {
      tryRustMod(base, [modName], lineNum, false);
    } else {
      tryRustMod(base ? `${base}/${stem}` : stem, [modName], lineNum, false);
    }
  }

  // 2. Single- and multi-line `use (crate|super|self)::...;` statements (supporting nested `{ ... }` and same-line `#[attr]`)
  const useRe = /(?:^|(?<=[;{}\n\]]))\s*(?:pub(?:\([^)]*\))?\s+)?use\s+(crate|super|self)::([^;]+);/g;
  for (let m = useRe.exec(cleaned); m !== null; m = useRe.exec(cleaned)) {
    const rootKind = m[1];
    const body = m[2];
    if (!rootKind || !body) continue;
    const useOffset = m.index + Math.max(0, m[0].indexOf('use'));
    const lineNum = lineAtOffset(useOffset);
    const inlineModDepth = inlineModDepthAt(useOffset);
    const expanded = expandRustUseTree([], body);
    for (const segs of expanded) {
      resolveExpandedPath(rootKind, segs, lineNum, inlineModDepth);
    }
  }
  return found;
}

/**
 * Polyglot intra-repo import resolver supporting JS/TS/JSX/TSX, Python, Go, and Rust.
 */
export function extractAndResolveRepoImports(
  fromFile: string,
  source: string,
  repoFileSet: ReadonlySet<string>,
  goModulePrefix: string | null = null
): { readonly targetFile: string; readonly line: number }[] {
  if (JS_TS_FILE_RE.test(fromFile)) {
    const out: { readonly targetFile: string; readonly line: number }[] = [];
    for (const imp of extractRelativeImports(source)) {
      const targetFile = resolveRelativeImport(fromFile, imp.spec, repoFileSet);
      if (targetFile) out.push({ targetFile, line: imp.line });
    }
    return out;
  }
  if (fromFile.endsWith('.py')) {
    return resolvePythonImports(fromFile, source, repoFileSet);
  }
  if (fromFile.endsWith('.go')) {
    return resolveGoImports(fromFile, source, repoFileSet, goModulePrefix);
  }
  if (fromFile.endsWith('.rs')) {
    return resolveRustImports(fromFile, source, repoFileSet);
  }
  return [];
}

interface NormalizedZoneInternal extends CompiledMapZone {
  readonly loc: SourceLoc | null;
}

/**
 * Statically validate a parsed `map` AST (or untrusted deserialized map payload)
 * and compute its dependency DAG closures.
 */
export function checkMap(mapAst: unknown): CheckMapResult {
  const diagnostics: Diagnostic[] = [];
  const zoneMap = new Map<string, NormalizedZoneInternal>();
  const beaconMap = new Map<string, CompiledMapBeacon>();

  const rootLoc = isRecord(mapAst) ? asSourceLoc(mapAst['loc']) : null;
  if (
    !isRecord(mapAst) ||
    mapAst['kind'] !== 'map' ||
    typeof mapAst['name'] !== 'string' ||
    !SAFE_IDENT_RE.test(mapAst['name']) ||
    !Array.isArray(mapAst['zones'])
  ) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', 'Expected a valid map declaration', rootLoc));
    return { ok: false, diagnostics, compiledMap: null };
  }
  const mapName = mapAst['name'];
  const rawZones = mapAst['zones'];
  const rawBeacons = mapAst['beacons'];

  if (rawBeacons !== undefined && !Array.isArray(rawBeacons)) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', `Map "${mapName}" beacons must be an array`, rootLoc));
    return { ok: false, diagnostics, compiledMap: null };
  }

  if (rawZones.length === 0) {
    diagnostics.push(makeDiagnostic('E_SYNTAX', `Map "${mapName}" must declare at least 1 zone`, rootLoc));
  }

  const normalizedZones: NormalizedZoneInternal[] = [];
  for (const z of rawZones) {
    if (!isRecord(z) || typeof z['name'] !== 'string' || !SAFE_IDENT_RE.test(z['name'])) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Map "${mapName}" contains a malformed zone entry`, rootLoc));
      continue;
    }
    const zName = z['name'];
    const zLoc = asSourceLoc(z['loc']) ?? rootLoc;
    const zGlobs = z['globs'];
    const zDepends = z['depends'];
    const zTier = z['tier'];

    if (!Array.isArray(zGlobs) || !zGlobs.every((g): g is string => typeof g === 'string')) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Zone "${zName}" globs must be an array of strings`, zLoc));
      continue;
    }
    if (zDepends !== undefined && (!Array.isArray(zDepends) || !zDepends.every((d): d is string => typeof d === 'string'))) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Zone "${zName}" depends must be an array of strings`, zLoc));
      continue;
    }
    if (zoneMap.has(zName)) {
      diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Duplicate zone "${zName}" in map "${mapName}"`, zLoc));
      continue;
    }
    if (!isZoneTier(zTier)) {
      diagnostics.push(
        makeDiagnostic(
          'E_SYNTAX',
          `Zone "${zName}" has invalid tier "${String(zTier)}" (expected docs, internal, contract, or security)`,
          zLoc
        )
      );
    }
    if (zGlobs.length === 0) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Zone "${zName}" must declare at least 1 path glob`, zLoc));
    }
    const cleanGlobs: string[] = [];
    for (const g of zGlobs) {
      if (isEmptyOrDotPath(g) || isUnsafeRepoPath(g)) {
        diagnostics.push(
          makeDiagnostic(
            'E_LOCK_VIOLATION',
            `Zone "${zName}" glob "${g}" is empty, bare ".", absolute, or escapes repository root`,
            zLoc
          )
        );
      } else {
        cleanGlobs.push(normalizePosix(g));
      }
    }
    const entry: NormalizedZoneInternal = {
      name: zName,
      globs: [...new Set(cleanGlobs)],
      tier: isZoneTier(zTier) ? zTier : 'internal',
      depends: [...new Set(zDepends ?? [])],
      restricted: Boolean(z['restricted']),
      loc: zLoc,
    };
    zoneMap.set(zName, entry);
    normalizedZones.push(entry);
  }

  // Validate zone depends references & check acyclic DAG
  for (const z of normalizedZones) {
    for (const dep of z.depends) {
      if (!zoneMap.has(dep)) {
        diagnostics.push(
          makeDiagnostic('E_UNKNOWN_REF', `Zone "${z.name}" depends on unknown zone "${dep}" in map "${mapName}"`, z.loc)
        );
      } else if (dep === z.name) {
        diagnostics.push(
          makeDiagnostic('E_MAP_CYCLE', `Zone "${z.name}" cannot depend on itself in map "${mapName}"`, z.loc)
        );
      }
    }
  }

  // Check static glob overlap between restricted and non-restricted zones
  for (let i = 0; i < normalizedZones.length; i += 1) {
    const a = normalizedZones[i];
    if (!a) continue;
    for (let j = i + 1; j < normalizedZones.length; j += 1) {
      const b = normalizedZones[j];
      if (!b || a.restricted === b.restricted) continue;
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
  const upstreamOf = new Map<string, Set<string>>();
  const downstreamOf = new Map<string, Set<string>>();
  for (const z of normalizedZones) downstreamOf.set(z.name, new Set([z.name]));

  const visiting = new Set<string>();
  const cycleReported = new Set<string>();
  function computeUpstream(name: string): Set<string> {
    const cached = upstreamOf.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) {
      if (!cycleReported.has(name)) {
        cycleReported.add(name);
        diagnostics.push(
          makeDiagnostic(
            'E_MAP_CYCLE',
            `Cyclic dependency detected in map "${mapName}" involving zone "${name}"`,
            zoneMap.get(name)?.loc ?? rootLoc
          )
        );
      }
      return new Set<string>();
    }
    visiting.add(name);
    const up = new Set<string>();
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
  const normalizedBeacons: CompiledMapBeacon[] = [];
  for (const b of rawBeacons ?? []) {
    if (
      !isRecord(b) ||
      typeof b['name'] !== 'string' ||
      !SAFE_IDENT_RE.test(b['name']) ||
      typeof b['kind'] !== 'string' ||
      !SAFE_IDENT_RE.test(b['kind'])
    ) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Map "${mapName}" contains a malformed beacon entry`, rootLoc));
      continue;
    }
    const bName = b['name'];
    const bKind = b['kind'];
    const bLoc = asSourceLoc(b['loc']) ?? rootLoc;
    const bCovers = b['covers'];
    const bMinKillRate = b['minKillRate'];

    if (beaconMap.has(bName)) {
      diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Duplicate beacon "${bName}" in map "${mapName}"`, bLoc));
      continue;
    }
    if (!Array.isArray(bCovers) || bCovers.length === 0 || !bCovers.every((zName): zName is string => typeof zName === 'string')) {
      diagnostics.push(makeDiagnostic('E_SYNTAX', `Beacon "${bName}" must cover at least 1 zone`, bLoc));
      continue;
    }
    for (const zName of bCovers) {
      if (!zoneMap.has(zName)) {
        diagnostics.push(
          makeDiagnostic('E_UNKNOWN_REF', `Beacon "${bName}" covers unknown zone "${zName}" in map "${mapName}"`, bLoc)
        );
      }
    }
    let validMinKillRate: number | null = null;
    if (bMinKillRate !== null && bMinKillRate !== undefined) {
      if (typeof bMinKillRate !== 'number' || !Number.isFinite(bMinKillRate) || bMinKillRate <= 0 || bMinKillRate > 100) {
        diagnostics.push(
          makeDiagnostic(
            'E_SYNTAX',
            `Beacon "${bName}" min percentage must be a finite number in (0, 100] (got ${String(bMinKillRate)})`,
            bLoc
          )
        );
      } else {
        validMinKillRate = bMinKillRate;
      }
    }
    const entry: CompiledMapBeacon = {
      name: bName,
      kind: bKind,
      covers: [...new Set(bCovers)],
      minKillRate: validMinKillRate,
    };
    beaconMap.set(bName, entry);
    normalizedBeacons.push(entry);
  }

  const core: CompiledMapCore = {
    name: mapName,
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

  const compiledMap: CompiledMap = {
    ...core,
    mapHash: computeMapHash(core),
  };

  if (diagnostics.length === 0) {
    return { ok: true, diagnostics, compiledMap };
  }
  return { ok: false, diagnostics, compiledMap };
}

/**
 * Re-validate a serialized/embedded compiled map object through `checkMap` and
 * verify its canonical `mapHash`, `upstream`, and `downstream` closures match
 * exactly, preventing poisoned `ir.map` payloads from bypassing T3/T5/locks.
 */
export function verifyCompiledMap(compiledMap: unknown, loc: SourceLoc | null = null): VerifyCompiledMapResult {
  if (
    !isRecord(compiledMap) ||
    typeof compiledMap['name'] !== 'string' ||
    !Array.isArray(compiledMap['zones']) ||
    !Array.isArray(compiledMap['beacons'])
  ) {
    return {
      ok: false,
      diagnostics: [makeDiagnostic('E_IR_TAMPERED', 'Compiled IR embedded map has invalid structure', loc)],
      compiledMap: null,
    };
  }
  const checked = checkMap({
    kind: 'map',
    name: compiledMap['name'],
    zones: compiledMap['zones'],
    beacons: compiledMap['beacons'],
    loc,
  });
  if (!checked.ok) {
    return { ok: false, diagnostics: checked.diagnostics, compiledMap: null };
  }
  const expected = checked.compiledMap;
  const rawHash = compiledMap['mapHash'];
  const rawCore: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(compiledMap)) {
    if (k !== 'mapHash') rawCore[k] = v;
  }
  const recomputedRawHash = crypto.createHash('sha256').update(stableStringify(rawCore)).digest('hex');

  const tampered =
    rawHash !== expected.mapHash ||
    recomputedRawHash !== expected.mapHash ||
    stableStringify(compiledMap['upstream']) !== stableStringify(expected.upstream) ||
    stableStringify(compiledMap['downstream']) !== stableStringify(expected.downstream);
  if (tampered) {
    return {
      ok: false,
      diagnostics: [
        makeDiagnostic(
          'E_IR_TAMPERED',
          `Compiled map "${expected.name}" failed canonical hash/topology re-verification (expected ${expected.mapHash.slice(0, 12)}, got ${String(rawHash).slice(0, 12)})`,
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
export function groundMapToRepo(
  compiledMap: CompiledMap,
  repoRoot: string,
  { strict = false }: GroundMapOptions = {}
): MapGroundingResult {
  const diagnostics: Diagnostic[] = [];
  const absRoot = path.resolve(repoRoot);
  const repoFiles = listRepoFiles(absRoot);
  const repoFileSet = new Set(repoFiles);

  const zoneFiles = new Map<string, string[]>(compiledMap.zones.map((z) => [z.name, []]));
  const fileZones = new Map<string, string[]>();

  for (const rel of repoFiles) {
    const matched: string[] = [];
    for (const z of compiledMap.zones) {
      if (z.globs.some((g) => matchGlob(g, rel))) {
        zoneFiles.get(z.name)?.push(rel);
        matched.push(z.name);
      }
    }
    if (matched.length > 0) fileZones.set(rel, matched);
  }

  const emptyZones: string[] = [];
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

  // Parse real intra-repo imports (JS/TS/JSX/TSX, Python, Go, Rust) across matched source files
  const observedEdges: ObservedZoneEdge[] = [];
  const undeclaredEdges: ObservedZoneEdge[] = [];
  const seenObserved = new Set<string>();
  const seenUndeclared = new Set<string>();
  const goModulePrefix = readGoModulePath(absRoot);

  for (const [rel, srcZones] of fileZones.entries()) {
    if (!CODE_FILE_RE.test(rel)) continue;
    let src: string;
    try {
      src = fs.readFileSync(path.join(absRoot, rel), 'utf8');
    } catch {
      continue;
    }
    const resolvedImports = extractAndResolveRepoImports(rel, src, repoFileSet, goModulePrefix);
    for (const { targetFile, line } of resolvedImports) {
      const dstZones = fileZones.get(targetFile);
      if (!dstZones || dstZones.length === 0) continue;

      for (const sz of srcZones) {
        const declaredUp = new Set(compiledMap.upstream[sz] ?? []);
        for (const dz of dstZones) {
          if (sz === dz) continue;
          const edgeKey = `${sz}->${dz}`;
          if (!seenObserved.has(edgeKey)) {
            seenObserved.add(edgeKey);
            observedEdges.push({ fromZone: sz, toZone: dz, fromFile: rel, toFile: targetFile, line });
          }
          if (!declaredUp.has(dz)) {
            const driftKey = `${sz}->${dz}:${rel}:${line}`;
            if (!seenUndeclared.has(driftKey)) {
              seenUndeclared.add(driftKey);
              undeclaredEdges.push({ fromZone: sz, toZone: dz, fromFile: rel, toFile: targetFile, line });
              diagnostics.push(
                makeDiagnostic(
                  'E_MAP_DRIFT',
                  `Undeclared map dependency: zone "${sz}" (${rel}:${line}) imports zone "${dz}" (${targetFile}), but "${sz}" does not declare "depends [${dz}]"`,
                  { file: path.join(absRoot, rel), line, col: 1 },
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

/**
 * Classify a list of repo-relative file paths into the zones of a CompiledMap.
 */
export function classifyFilesToZones(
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

/**
 * Closed-loop Map Sync advisor: compares live on-disk repository files and real
 * relative imports against a CompiledMap, reporting undeclared cross-zone edges,
 * unused declared depends edges, unmapped code files, empty zones, and actionable
 * patch suggestions.
 */
export function computeMapSyncReport(compiledMap: CompiledMap, repoRoot: string): MapSyncReport {
  const absRoot = path.resolve(repoRoot);
  const ground = groundMapToRepo(compiledMap, absRoot, { strict: true });
  const repoFiles = listRepoFiles(absRoot);

  const unmappedCodeFiles: string[] = [];
  for (const rel of repoFiles) {
    if (!CODE_FILE_RE.test(rel)) continue;
    const matched = compiledMap.zones.some((z) => z.globs.some((g) => matchGlob(g, rel)));
    if (!matched) unmappedCodeFiles.push(rel);
  }
  unmappedCodeFiles.sort();

  const observedPairs = new Set(ground.observedEdges.map((e) => `${e.fromZone}->${e.toZone}`));
  const unusedDeclaredEdges: UnusedDeclaredEdge[] = [];
  for (const z of compiledMap.zones) {
    for (const dep of z.depends) {
      if (!observedPairs.has(`${z.name}->${dep}`)) {
        unusedDeclaredEdges.push({ fromZone: z.name, toZone: dep });
      }
    }
  }

  const suggestions: MapSyncSuggestion[] = [];
  const seenAdd = new Set<string>();
  for (const u of ground.undeclaredEdges) {
    const key = `${u.fromZone}->${u.toZone}`;
    if (seenAdd.has(key)) continue;
    seenAdd.add(key);
    suggestions.push({
      kind: 'add_depend',
      zone: u.fromZone,
      target: u.toZone,
      detail: `Add "${u.toZone}" to zone "${u.fromZone}" depends [...] (observed at ${u.fromFile}:${u.line} -> ${u.toFile})`,
    });
  }
  for (const f of unmappedCodeFiles) {
    suggestions.push({
      kind: 'map_file',
      zone: null,
      target: f,
      detail: `Assign unmapped code file "${f}" to an appropriate zone in map "${compiledMap.name}"`,
    });
  }
  for (const empty of ground.emptyZones) {
    suggestions.push({
      kind: 'remove_empty_zone',
      zone: empty,
      target: empty,
      detail: `Zone "${empty}" matches 0 files on disk; update globs or remove dead zone`,
    });
  }
  for (const unused of unusedDeclaredEdges) {
    suggestions.push({
      kind: 'remove_unused_depend',
      zone: unused.fromZone,
      target: unused.toZone,
      detail: `Zone "${unused.fromZone}" declares depends [${unused.toZone}] with 0 observed relative imports`,
    });
  }

  return {
    ok: ground.undeclaredEdges.length === 0 && ground.emptyZones.length === 0,
    map: compiledMap.name,
    mapHash: compiledMap.mapHash,
    repoRoot: absRoot,
    matchedFileCount: ground.matchedFileCount,
    unmappedCodeFiles,
    emptyZones: ground.emptyZones,
    observedEdges: ground.observedEdges,
    undeclaredEdges: ground.undeclaredEdges,
    unusedDeclaredEdges,
    suggestions,
  };
}

function longestCommonDirSegments(a: string, b: string): number {
  const sa = normalizePosix(a).split('/').slice(0, -1);
  const sb = normalizePosix(b).split('/').slice(0, -1);
  let i = 0;
  while (i < sa.length && i < sb.length && sa[i] === sb[i]) i += 1;
  return i;
}

function wouldIntroduceZoneCycle(
  zones: ReadonlyArray<{ readonly name: string; readonly depends: readonly string[] }>,
  fromZone: string,
  toZone: string
): boolean {
  if (fromZone === toZone) return true;
  const adj = new Map<string, string[]>();
  for (const z of zones) {
    adj.set(z.name, [...z.depends]);
  }
  const existing = adj.get(fromZone) ?? [];
  if (!existing.includes(toZone)) adj.set(fromZone, [...existing, toZone]);
  const stack: string[] = [toZone];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === fromZone) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const nxt of adj.get(cur) ?? []) {
      if (!visited.has(nxt)) stack.push(nxt);
    }
  }
  return false;
}

interface MapScanToken {
  readonly kind: 'IDENT' | 'STRING' | 'LBRACK' | 'RBRACK' | 'LBRACE' | 'RBRACE' | 'COMMA' | 'OTHER';
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

interface ParsedDependsSpan {
  readonly bracketed: boolean;
  readonly start: number;
  readonly end: number;
  readonly items: string[];
}

interface ParsedZoneSpan {
  readonly name: string;
  readonly isBracketedGlobs: boolean;
  readonly globStart: number;
  readonly globEnd: number;
  readonly lastGlobStringEnd: number;
  readonly trailingCommaEnd: number;
  readonly existingDepends: Set<string>;
  readonly lastDepends: ParsedDependsSpan | null;
  readonly insertDependsPos: number;
}

interface ParsedMapBodySpans {
  readonly openBrace: number;
  readonly closeBrace: number;
  readonly zones: Map<string, ParsedZoneSpan>;
}

const RESERVED_MAP_ZONE_KEYWORDS = new Set([
  'map',
  'map_template',
  'zone',
  'tier',
  'depends',
  'restricted',
  'beacon',
  'kind',
  'covers',
  'min',
  'flight',
  'envelope',
  'lane',
  'lanes',
  'pulse',
  'vote',
  'sequence',
  'destination',
  'frame',
  'procedure',
  'use',
  'from',
  'as',
  'in',
  'on',
  'over',
  'list',
  'glob',
  'true',
  'false',
  'internal',
  'contract',
  'security',
]);

function scanMapTokens(source: string): MapScanToken[] {
  const tokens: MapScanToken[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '#' || (ch === '/' && source[i + 1] === '/')) {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < n && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < n) i += 2;
        else i += 1;
      }
      if (i < n && source[i] === '"') i += 1;
      tokens.push({ kind: 'STRING', value: source.slice(start, i), start, end: i });
      continue;
    }
    if (ch === '[') {
      tokens.push({ kind: 'LBRACK', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === ']') {
      tokens.push({ kind: 'RBRACK', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === '{') {
      tokens.push({ kind: 'LBRACE', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === '}') {
      tokens.push({ kind: 'RBRACE', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'COMMA', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_-]/.test(source[i]!)) i += 1;
      tokens.push({ kind: 'IDENT', value: source.slice(start, i), start, end: i });
      continue;
    }
    tokens.push({ kind: 'OTHER', value: ch, start: i, end: i + 1 });
    i += 1;
  }
  return tokens;
}

function findMapBodySpans(source: string, mapName: string): ParsedMapBodySpans | null {
  const tokens = scanMapTokens(source);
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (t.kind === 'IDENT' && t.value === 'map' && tokens[i + 1]?.kind === 'IDENT' && tokens[i + 1]!.value === mapName) {
      let j = i + 2;
      while (j < tokens.length && tokens[j]!.kind !== 'LBRACE') j += 1;
      if (j >= tokens.length) return null;
      const openBrace = tokens[j]!.start;
      j += 1;
      let depth = 1;
      const zones = new Map<string, ParsedZoneSpan>();
      while (j < tokens.length && depth > 0) {
        const cur = tokens[j]!;
        if (cur.kind === 'LBRACE') {
          depth += 1;
          j += 1;
          continue;
        }
        if (cur.kind === 'RBRACE') {
          depth -= 1;
          if (depth === 0) {
            return { openBrace, closeBrace: cur.start, zones };
          }
          j += 1;
          continue;
        }
        if (depth === 1 && cur.kind === 'IDENT' && cur.value === 'zone' && tokens[j + 1]?.kind === 'IDENT') {
          const zName = tokens[j + 1]!.value;
          let k = j + 2;
          let isBracketedGlobs = false;
          let globStart = -1;
          let globEnd = -1;
          let lastGlobStringEnd = -1;
          let trailingCommaEnd = -1;
          if (tokens[k]?.kind === 'LBRACK') {
            isBracketedGlobs = true;
            globStart = tokens[k]!.start;
            k += 1;
            while (k < tokens.length && tokens[k]!.kind !== 'RBRACK') {
              if (tokens[k]!.kind === 'STRING') {
                lastGlobStringEnd = tokens[k]!.end;
                trailingCommaEnd = -1;
              } else if (tokens[k]!.kind === 'COMMA' && lastGlobStringEnd >= 0) {
                trailingCommaEnd = tokens[k]!.end;
              }
              k += 1;
            }
            if (k < tokens.length) {
              globEnd = tokens[k]!.end;
              k += 1;
            }
          } else if (tokens[k]?.kind === 'STRING') {
            globStart = tokens[k]!.start;
            globEnd = tokens[k]!.end;
            lastGlobStringEnd = tokens[k]!.end;
            k += 1;
          }
          let insertDependsPos = globEnd;
          const existingDepends = new Set<string>();
          let lastDepends: ParsedDependsSpan | null = null;
          while (k < tokens.length && tokens[k]!.kind === 'IDENT') {
            const mod = tokens[k]!.value;
            if (mod === 'tier') {
              k += 1;
              if (k < tokens.length && tokens[k]!.kind === 'IDENT') {
                insertDependsPos = tokens[k]!.end;
                k += 1;
              }
            } else if (mod === 'restricted') {
              insertDependsPos = tokens[k]!.end;
              k += 1;
            } else if (mod === 'depends') {
              k += 1;
              if (tokens[k]?.kind === 'LBRACK') {
                const depStart = tokens[k]!.start;
                k += 1;
                const items: string[] = [];
                while (k < tokens.length && tokens[k]!.kind !== 'RBRACK') {
                  if (tokens[k]!.kind === 'IDENT') {
                    items.push(tokens[k]!.value);
                    existingDepends.add(tokens[k]!.value);
                  }
                  k += 1;
                }
                if (k < tokens.length) {
                  const depEnd = tokens[k]!.end;
                  lastDepends = { bracketed: true, start: depStart, end: depEnd, items };
                  insertDependsPos = depEnd;
                  k += 1;
                }
              } else if (tokens[k]?.kind === 'IDENT') {
                const depTok = tokens[k]!;
                existingDepends.add(depTok.value);
                lastDepends = { bracketed: false, start: depTok.start, end: depTok.end, items: [depTok.value] };
                insertDependsPos = depTok.end;
                k += 1;
              }
            } else {
              break;
            }
          }
          if (globStart >= 0 && globEnd > globStart) {
            zones.set(zName, {
              name: zName,
              isBracketedGlobs,
              globStart,
              globEnd,
              lastGlobStringEnd,
              trailingCommaEnd,
              existingDepends,
              lastDepends,
              insertDependsPos,
            });
          }
          j = k;
          continue;
        }
        j += 1;
      }
      return null;
    }
    i += 1;
  }
  return null;
}

function unmappedBucketKey(filePath: string): string {
  const parts = normalizePosix(filePath).split('/').filter(Boolean);
  if (parts.length <= 1) return 'misc';
  if ((parts[0] === 'src' || parts[0] === 'lib' || parts[0] === 'packages') && parts.length >= 3) {
    return `${parts[0]}_${parts[1]}`;
  }
  return parts[0]!;
}

function sanitizeNewZoneName(raw: string, usedNames: Set<string>): string {
  let base = raw
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  if (!base || /^\d/.test(base) || RESERVED_MAP_ZONE_KEYWORDS.has(base)) {
    base = `z_${base || 'unmapped'}`;
  }
  let candidate = base;
  let suffix = 2;
  while (usedNames.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

/**
 * Safely apply additive map-sync updates directly to a `*.map.fbw` file:
 *   1. Assigns unmapped code files to the best-matching non-restricted zone (by longest shared directory prefix),
 *      or creates a new non-restricted zone when no existing non-restricted zone shares a directory prefix.
 *   2. Re-runs dependency discovery over the updated zone layout and appends missing `depends` edges between
 *      non-restricted zones (refusing restricted boundaries and cycles).
 *   3. Uses comment- and string-aware token scanning so single-glob zones, single-ident `depends`,
 *      multi-line blocks, and trailing `#` comments are patched cleanly.
 */
export function applyMapSyncToFile(
  mapFilePath: string,
  compiledMap: CompiledMap,
  repoRoot: string,
  options?: { readonly validateSource?: (nextSource: string) => void }
): MapSyncApplyResult {
  const absMap = path.resolve(mapFilePath);
  const absRoot = path.resolve(repoRoot);
  const initialReport = computeMapSyncReport(compiledMap, absRoot);

  const filesAdded: Array<{ readonly file: string; readonly zone: string }> = [];
  const dependsAdded: Array<{ readonly fromZone: string; readonly toZone: string }> = [];
  const skippedRestricted: Array<{ readonly kind: 'map_file' | 'add_depend'; readonly detail: string }> = [];
  const skippedCycles: Array<{ readonly fromZone: string; readonly toZone: string }> = [];

  const nonRestrictedZones = compiledMap.zones.filter((z) => !z.restricted);
  const usedZoneNames = new Set(compiledMap.zones.map((z) => z.name));

  const plannedFilesByZone = new Map<string, string[]>();
  const newZonesByBucket = new Map<string, { readonly name: string; readonly files: string[]; readonly depends: string[] }>();

  // Pass 1: Assign unmapped files to best-matching non-restricted zone (score > 0), else create a new non-restricted zone
  for (const unmapped of initialReport.unmappedCodeFiles) {
    let bestZone = nonRestrictedZones[0] ?? null;
    let bestScore = 0;
    for (const z of nonRestrictedZones) {
      let zoneScore = 0;
      for (const g of z.globs) {
        const staticRef = g.replace(/\*.*$/, 'placeholder');
        const score = longestCommonDirSegments(unmapped, staticRef);
        if (score > zoneScore) zoneScore = score;
      }
      if (zoneScore > bestScore) {
        bestScore = zoneScore;
        bestZone = z;
      }
    }
    if (bestZone && bestScore > 0) {
      const list = plannedFilesByZone.get(bestZone.name) ?? [];
      list.push(unmapped);
      plannedFilesByZone.set(bestZone.name, list);
      filesAdded.push({ file: unmapped, zone: bestZone.name });
    } else {
      const bucket = unmappedBucketKey(unmapped);
      let entry = newZonesByBucket.get(bucket);
      if (!entry) {
        const newName = sanitizeNewZoneName(bucket, usedZoneNames);
        entry = { name: newName, files: [], depends: [] };
        newZonesByBucket.set(bucket, entry);
      }
      entry.files.push(unmapped);
      filesAdded.push({ file: unmapped, zone: entry.name });
    }
  }

  // Pass 2: Re-evaluate cross-zone imports using the updated zone layout (including newly mapped files & zones)
  const postFileZones = [
    ...compiledMap.zones.map((z) => ({
      ...z,
      globs: [...z.globs, ...(plannedFilesByZone.get(z.name) ?? [])],
    })),
    ...[...newZonesByBucket.values()].map((nz) => ({
      name: nz.name,
      globs: [...nz.files],
      tier: 'internal' as const,
      depends: [] as string[],
      restricted: false,
    })),
  ];
  const postFileMap: CompiledMap = {
    ...compiledMap,
    zones: postFileZones,
  };
  const postFileReport =
    filesAdded.length > 0 ? computeMapSyncReport(postFileMap, absRoot) : initialReport;

  const zoneByName = new Map(postFileZones.map((z) => [z.name, z]));
  const newZoneByName = new Map([...newZonesByBucket.values()].map((nz) => [nz.name, nz]));
  const workingZones = postFileZones.map((z) => ({ name: z.name, depends: [...z.depends] }));
  const plannedDepsByExistingZone = new Map<string, string[]>();
  const seenEdges = new Set<string>();

  for (const u of postFileReport.undeclaredEdges) {
    const key = `${u.fromZone}->${u.toZone}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    const fromZ = zoneByName.get(u.fromZone);
    const toZ = zoneByName.get(u.toZone);
    if (!fromZ || !toZ) continue;
    if (fromZ.restricted || toZ.restricted) {
      skippedRestricted.push({
        kind: 'add_depend',
        detail: `Refusing to auto-add depends edge ${u.fromZone} -> ${u.toZone} involving restricted zone`,
      });
      continue;
    }
    if (wouldIntroduceZoneCycle(workingZones, u.fromZone, u.toZone)) {
      skippedCycles.push({ fromZone: u.fromZone, toZone: u.toZone });
      continue;
    }
    const w = workingZones.find((z) => z.name === u.fromZone);
    if (w && !w.depends.includes(u.toZone)) w.depends.push(u.toZone);
    const createdZone = newZoneByName.get(u.fromZone);
    if (createdZone) {
      if (!createdZone.depends.includes(u.toZone)) createdZone.depends.push(u.toZone);
    } else {
      const list = plannedDepsByExistingZone.get(u.fromZone) ?? [];
      if (!list.includes(u.toZone)) list.push(u.toZone);
      plannedDepsByExistingZone.set(u.fromZone, list);
    }
    dependsAdded.push({ fromZone: u.fromZone, toZone: u.toZone });
  }

  let source = fs.readFileSync(absMap, 'utf8');
  let changed = false;

  // Apply Pass 1 edits to existing zones (handles `[...]` with inline/trailing `#` comments, empty `[]`, and single-string `"..."` zones)
  for (const [zoneName, newFiles] of plannedFilesByZone.entries()) {
    if (newFiles.length === 0) continue;
    const body = findMapBodySpans(source, compiledMap.name);
    const span = body?.zones.get(zoneName);
    if (!span) continue;
    const serialized = newFiles.map((f) => JSON.stringify(f));
    if (span.isBracketedGlobs) {
      if (span.lastGlobStringEnd < 0) {
        source = `${source.slice(0, span.globStart)}[${serialized.join(', ')}]${source.slice(span.globEnd)}`;
      } else {
        const inner = source.slice(span.globStart + 1, span.globEnd - 1);
        const isMultiline = inner.includes('\n');
        const hasTrailingComma = span.trailingCommaEnd >= 0;
        const anchorPos = hasTrailingComma ? span.trailingCommaEnd : span.lastGlobStringEnd;
        if (isMultiline) {
          const indentMatch = inner.match(/\n([ \t]+)"/);
          const itemIndent = indentMatch?.[1] ?? '    ';
          const additions = serialized.map((s) => `${itemIndent}${s}`).join(',\n');
          const afterAnchor = source.slice(anchorPos, span.globEnd - 1);
          const nlIdx = afterAnchor.indexOf('\n');
          if (nlIdx >= 0) {
            const lineRest = afterAnchor.slice(0, nlIdx);
            const restAfterLine = afterAnchor.slice(nlIdx);
            const comma = hasTrailingComma ? '' : ',';
            source = `${source.slice(0, anchorPos)}${comma}${lineRest}\n${additions}${restAfterLine}${source.slice(span.globEnd - 1)}`;
          } else {
            const comma = hasTrailingComma ? '' : ',';
            source = `${source.slice(0, anchorPos)}${comma}\n${additions}\n${source.slice(anchorPos)}`;
          }
        } else {
          const comma = hasTrailingComma ? '' : ',';
          source = `${source.slice(0, anchorPos)}${comma} ${serialized.join(', ')}${source.slice(anchorPos)}`;
        }
      }
    } else {
      const origLiteral = source.slice(span.globStart, span.globEnd);
      source = `${source.slice(0, span.globStart)}[${origLiteral}, ${serialized.join(', ')}]${source.slice(span.globEnd)}`;
    }
    changed = true;
  }

  // Apply Pass 2 depends edits to existing zones (handles single-ident, multiline, and `#` comments)
  for (const [zoneName, newDeps] of plannedDepsByExistingZone.entries()) {
    if (newDeps.length === 0) continue;
    const body = findMapBodySpans(source, compiledMap.name);
    const span = body?.zones.get(zoneName);
    if (!span) continue;
    const missing = newDeps.filter((d) => !span.existingDepends.has(d));
    if (missing.length === 0) continue;
    if (span.lastDepends) {
      const merged = [...span.lastDepends.items, ...missing];
      const replacement = `[${merged.join(', ')}]`;
      source = `${source.slice(0, span.lastDepends.start)}${replacement}${source.slice(span.lastDepends.end)}`;
    } else {
      source = `${source.slice(0, span.insertDependsPos)} depends [${missing.join(', ')}]${source.slice(span.insertDependsPos)}`;
    }
    changed = true;
  }

  // Insert newly created non-restricted zones right before the closing `}` of the map block
  if (newZonesByBucket.size > 0) {
    const body = findMapBodySpans(source, compiledMap.name);
    if (body) {
      const blocks: string[] = [];
      for (const nz of newZonesByBucket.values()) {
        const filesBody = nz.files.map((f) => `    ${JSON.stringify(f)}`).join(',\n');
        const depClause = nz.depends.length > 0 ? ` depends [${nz.depends.join(', ')}]` : '';
        blocks.push(`  zone ${nz.name} [\n${filesBody}\n  ] tier internal${depClause}\n`);
      }
      const before = source.slice(0, body.closeBrace);
      const sep = before.endsWith('\n') ? '\n' : '\n\n';
      source = `${before}${sep}${blocks.join('\n')}${source.slice(body.closeBrace)}`;
      changed = true;
    }
  }

  if (changed) {
    // Structural & optional full-parser validation BEFORE mutating the map file on disk
    const verifiedBody = findMapBodySpans(source, compiledMap.name);
    if (!verifiedBody) {
      throw new FbwError('E_SYNTAX', `map-sync --apply aborted: patched map "${compiledMap.name}" failed structural validation`);
    }
    if (options?.validateSource) {
      options.validateSource(source);
    }
    fs.writeFileSync(absMap, source, 'utf8');
  }

  return {
    ok: skippedRestricted.length === 0 && skippedCycles.length === 0,
    mapPath: absMap,
    mapName: compiledMap.name,
    changed,
    filesAdded,
    dependsAdded,
    skippedRestricted,
    skippedCycles,
    mapHash: compiledMap.mapHash,
    remainingUndeclared: Math.max(0, postFileReport.undeclaredEdges.length - dependsAdded.length),
    remainingUnmapped: Math.max(0, initialReport.unmappedCodeFiles.length - filesAdded.length),
  };
}

import { FbwError } from './errors.ts';
import type { MultiCharOperator, SingleCharOperator, Token } from './types.ts';

const MULTI_OPS = new Set<string>(['||', '>>', '<=', '>=', '!=', '->']);
const SINGLE_OPS = new Set<string>(['{', '}', '[', ']', '(', ')', ':', ',', '=', '~', '&', '+', '.']);

function isMultiOp(s: string): s is MultiCharOperator {
  return MULTI_OPS.has(s);
}

function isSingleOp(s: string): s is SingleCharOperator {
  return SINGLE_OPS.has(s);
}

export function tokenize(source: string, file = '<input>'): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  while (i < source.length) {
    const ch = source[i];
    if (ch === undefined) break;

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      col += 1;
      continue;
    }
    if (ch === '\n') {
      i += 1;
      line += 1;
      col = 1;
      continue;
    }

    // Comments (# ... or // ...)
    if (ch === '#' || (ch === '/' && source[i + 1] === '/')) {
      while (i < source.length && source[i] !== '\n') {
        i += 1;
        col += 1;
      }
      continue;
    }

    const startLine = line;
    const startCol = col;

    // Multi-character operators
    const two = source.slice(i, i + 2);
    if (isMultiOp(two)) {
      tokens.push({ type: 'OP', value: two, raw: two, file, line: startLine, col: startCol });
      i += 2;
      col += 2;
      continue;
    }

    // Single-character operators
    if (isSingleOp(ch)) {
      tokens.push({ type: 'OP', value: ch, raw: ch, file, line: startLine, col: startCol });
      i += 1;
      col += 1;
      continue;
    }

    // Strings ("..." with escape handling)
    if (ch === '"') {
      i += 1;
      col += 1;
      let val = '';
      let closed = false;
      while (i < source.length) {
        const c = source[i];
        if (c === undefined) break;
        if (c === '\\') {
          const next = source[i + 1];
          if (next === 'n') val += '\n';
          else if (next === 't') val += '\t';
          else if (next === '"') val += '"';
          else if (next === '\\') val += '\\';
          else val += next ?? '';
          i += 2;
          col += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          col += 1;
          closed = true;
          break;
        }
        if (c === '\n') {
          line += 1;
          col = 1;
        } else {
          col += 1;
        }
        val += c;
        i += 1;
      }
      if (!closed) {
        throw new FbwError('E_SYNTAX', 'Unterminated string literal', { file, line: startLine, col: startCol });
      }
      tokens.push({ type: 'STRING', value: val, raw: val, file, line: startLine, col: startCol });
      continue;
    }

    // USD budget ($1.50)
    if (ch === '$') {
      const m = source.slice(i + 1).match(/^\d+(?:\.\d+)?/);
      if (!m?.[0]) {
        throw new FbwError('E_SYNTAX', 'Expected numeric amount after "$"', { file, line: startLine, col: startCol });
      }
      const raw = '$' + m[0];
      tokens.push({ type: 'BUDGET', value: Number(m[0]), raw, file, line: startLine, col: startCol });
      i += raw.length;
      col += raw.length;
      continue;
    }

    // Numbers, durations (60s/5m/24h/100ms), percentages (80%)
    if (/\d/.test(ch)) {
      const m = source.slice(i).match(/^(\d+(?:\.\d+)?)(ms|s|m|h|%)?/);
      if (m?.[0] !== undefined && m[1] !== undefined) {
        const raw = m[0];
        const num = Number(m[1]);
        const unit = m[2];
        if (unit === '%') {
          tokens.push({ type: 'PERCENT', value: num, raw, file, line: startLine, col: startCol });
        } else if (unit === 'ms' || unit === 's' || unit === 'm' || unit === 'h') {
          const mult = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
          tokens.push({ type: 'DURATION', value: { ms: num * mult, raw }, raw, file, line: startLine, col: startCol });
        } else {
          tokens.push({ type: 'NUMBER', value: num, raw, file, line: startLine, col: startCol });
        }
        i += raw.length;
        col += raw.length;
        continue;
      }
    }

    // Identifiers & keywords
    if (/[A-Za-z_]/.test(ch)) {
      const m = source.slice(i).match(/^[A-Za-z_][A-Za-z0-9_-]*/);
      if (m?.[0] !== undefined) {
        const val = m[0];
        tokens.push({ type: 'IDENT', value: val, raw: val, file, line: startLine, col: startCol });
        i += val.length;
        col += val.length;
        continue;
      }
    }

    throw new FbwError('E_SYNTAX', `Unexpected character "${ch}"`, { file, line: startLine, col: startCol });
  }

  tokens.push({ type: 'EOF', value: '', raw: '', file, line, col });
  return tokens;
}

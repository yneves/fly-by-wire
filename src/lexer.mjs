import { FbwError } from './errors.mjs';

const MULTI_OPS = ['||', '>>', '<=', '>=', '!=', '->'];
const SINGLE_OPS = new Set(['{', '}', '[', ']', '(', ')', ':', ',', '=', '~', '&', '+']);

export function tokenize(source, file = '<input>') {
  const tokens = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const push = (type, value, startLine, startCol, raw = value) => {
    tokens.push({ type, value, raw, file, line: startLine, col: startCol });
  };

  while (i < source.length) {
    const ch = source[i];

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
    if (MULTI_OPS.includes(two)) {
      push('OP', two, startLine, startCol);
      i += 2;
      col += 2;
      continue;
    }

    // Single-character operators
    if (SINGLE_OPS.has(ch)) {
      push('OP', ch, startLine, startCol);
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
      push('STRING', val, startLine, startCol);
      continue;
    }

    // USD budget ($1.50)
    if (ch === '$') {
      const m = source.slice(i + 1).match(/^\d+(?:\.\d+)?/);
      if (!m) {
        throw new FbwError('E_SYNTAX', 'Expected numeric amount after "$"', { file, line: startLine, col: startCol });
      }
      const raw = '$' + m[0];
      push('BUDGET', Number(m[0]), startLine, startCol, raw);
      i += raw.length;
      col += raw.length;
      continue;
    }

    // Numbers, durations (60s/5m/24h/100ms), percentages (80%)
    if (/\d/.test(ch)) {
      const m = source.slice(i).match(/^(\d+(?:\.\d+)?)(ms|s|m|h|%)?/);
      const raw = m[0];
      const num = Number(m[1]);
      const unit = m[2];
      if (unit === '%') {
        push('PERCENT', num, startLine, startCol, raw);
      } else if (unit === 'ms' || unit === 's' || unit === 'm' || unit === 'h') {
        const mult = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
        push('DURATION', { ms: num * mult, raw }, startLine, startCol, raw);
      } else {
        push('NUMBER', num, startLine, startCol, raw);
      }
      i += raw.length;
      col += raw.length;
      continue;
    }

    // Identifiers & keywords
    if (/[A-Za-z_]/.test(ch)) {
      const m = source.slice(i).match(/^[A-Za-z_][A-Za-z0-9_-]*/);
      const val = m[0];
      push('IDENT', val, startLine, startCol);
      i += val.length;
      col += val.length;
      continue;
    }

    throw new FbwError('E_SYNTAX', `Unexpected character "${ch}"`, { file, line: startLine, col: startCol });
  }

  push('EOF', '', line, col);
  return tokens;
}

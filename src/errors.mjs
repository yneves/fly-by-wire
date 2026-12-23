export function makeDiagnostic(code, message, loc = null, extra = {}) {
  return {
    code,
    severity: 'error',
    message,
    file: loc?.file ?? null,
    line: loc?.line ?? 0,
    col: loc?.col ?? 0,
    ...extra,
  };
}

export class FbwError extends Error {
  constructor(code, message, loc = null, diagnostics = null) {
    const prefix = loc?.file
      ? `${loc.file}:${loc.line}:${loc.col}: `
      : loc?.line
        ? `line ${loc.line}:${loc.col}: `
        : '';
    super(`${prefix}[${code}] ${message}`);
    this.name = 'FbwError';
    this.code = code;
    this.loc = loc;
    this.diagnostics = diagnostics ?? [makeDiagnostic(code, message, loc)];
  }
}

export function formatDiagnostics(diagnostics) {
  return diagnostics
    .map((d) => {
      const where = d.file
        ? `${d.file}:${d.line}:${d.col}: `
        : d.line
          ? `line ${d.line}:${d.col}: `
          : '';
      return `${where}[${d.code}] ${d.message}`;
    })
    .join('\n');
}

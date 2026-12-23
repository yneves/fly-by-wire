import type { Diagnostic, DiagnosticCode, DiagnosticExtra, SourceLoc } from './types.ts';

export function makeDiagnostic(
  code: DiagnosticCode,
  message: string,
  loc: SourceLoc | null = null,
  extra: DiagnosticExtra = {}
): Diagnostic {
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
  readonly code: DiagnosticCode;
  readonly loc: SourceLoc | null;
  readonly diagnostics: Diagnostic[];

  constructor(
    code: DiagnosticCode,
    message: string,
    loc: SourceLoc | null = null,
    diagnostics: Diagnostic[] | null = null
  ) {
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

export function formatDiagnostics(diagnostics: readonly Diagnostic[]): string {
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

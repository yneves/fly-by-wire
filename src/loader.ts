import fs from 'node:fs';
import path from 'node:path';
import { FbwError } from './errors.ts';
import { parseSource } from './parser.ts';
import { instantiateMaps } from './templates.ts';
import type {
  EnvelopeAst,
  ImportDeclKind,
  LoadedProgram,
  MapAst,
  MapTemplateAst,
  ProcedureAst,
  PulseAst,
  SourceLoc,
  UseImportAst,
  VoteAst,
} from './types.ts';

export const MAX_IMPORT_DEPTH = 16;

export interface LoadProgramOptions {
  readonly repoRoot?: string;
  readonly maxDepth?: number;
}

interface OriginIdentity {
  readonly originFile: string;
  readonly originName: string;
}

interface TrackedDecl<T> extends OriginIdentity {
  readonly decl: T;
}

type ReusableDecl =
  | { readonly kind: 'envelope'; readonly value: EnvelopeAst; readonly origin: OriginIdentity }
  | { readonly kind: 'map'; readonly value: MapAst; readonly origin: OriginIdentity }
  | { readonly kind: 'map_template'; readonly value: MapTemplateAst; readonly origin: OriginIdentity }
  | { readonly kind: 'procedure'; readonly value: ProcedureAst; readonly origin: OriginIdentity }
  | { readonly kind: 'pulse'; readonly value: PulseAst; readonly origin: OriginIdentity }
  | { readonly kind: 'vote'; readonly value: VoteAst; readonly origin: OriginIdentity };

interface InternalLoadedModule {
  readonly program: LoadedProgram;
  readonly maxSubtreeDepth: number;
  readonly envelopes: ReadonlyMap<string, TrackedDecl<EnvelopeAst>>;
  readonly maps: ReadonlyMap<string, TrackedDecl<MapAst>>;
  readonly mapTemplates: ReadonlyMap<string, TrackedDecl<MapTemplateAst>>;
  readonly procedures: ReadonlyMap<string, TrackedDecl<ProcedureAst>>;
  readonly pulses: ReadonlyMap<string, TrackedDecl<PulseAst>>;
  readonly votes: ReadonlyMap<string, TrackedDecl<VoteAst>>;
}

function isInsideDir(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveContainedImportPath(
  importPath: string,
  fromFile: string,
  realRepoRoot: string,
  loc: SourceLoc
): string {
  const trimmed = importPath.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    path.isAbsolute(trimmed) ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.includes('\0')
  ) {
    throw new FbwError(
      'E_LOCK_VIOLATION',
      `Import path "${importPath}" must be a safe repository-relative path`,
      loc
    );
  }
  if (!trimmed.endsWith('.fbw')) {
    throw new FbwError(
      'E_LOCK_VIOLATION',
      `Import path "${importPath}" must reference a ".fbw" file`,
      loc
    );
  }

  const candidate = path.resolve(path.dirname(fromFile), trimmed);
  if (!isInsideDir(realRepoRoot, candidate)) {
    throw new FbwError(
      'E_LOCK_VIOLATION',
      `Import path "${importPath}" escapes repository root "${realRepoRoot}"`,
      loc
    );
  }

  if (!fs.existsSync(candidate)) {
    throw new FbwError('E_UNKNOWN_REF', `Imported file "${importPath}" was not found`, loc);
  }

  const realTarget = fs.realpathSync(candidate);
  if (!isInsideDir(realRepoRoot, realTarget)) {
    throw new FbwError(
      'E_LOCK_VIOLATION',
      `Imported file "${importPath}" resolves via symlink outside repository root`,
      loc
    );
  }
  if (!realTarget.endsWith('.fbw')) {
    throw new FbwError(
      'E_LOCK_VIOLATION',
      `Imported file "${importPath}" resolves via symlink to non-".fbw" file`,
      loc
    );
  }
  if (!fs.statSync(realTarget).isFile()) {
    throw new FbwError('E_LOCK_VIOLATION', `Import target "${importPath}" is not a regular file`, loc);
  }
  return realTarget;
}

function renameEnvelope(e: EnvelopeAst, name: string): EnvelopeAst {
  return name === e.name ? e : { ...e, name };
}

function renameMap(m: MapAst, name: string): MapAst {
  return name === m.name ? m : { ...m, name };
}

function renameMapTemplate(t: MapTemplateAst, name: string): MapTemplateAst {
  return name === t.name ? t : { ...t, name };
}

function renameProcedure(p: ProcedureAst, name: string): ProcedureAst {
  return name === p.name ? p : { ...p, name };
}

function renamePulse(p: PulseAst, name: string): PulseAst {
  return name === p.name ? p : { ...p, name };
}

function renameVote(v: VoteAst, name: string): VoteAst {
  return name === v.name ? v : { ...v, name };
}

function lookupSymbolInModule(
  mod: InternalLoadedModule,
  name: string,
  kind: ImportDeclKind | null,
  loc: SourceLoc
): ReusableDecl {
  const matches: ReusableDecl[] = [];

  if (kind === null || kind === 'envelope') {
    const found = mod.envelopes.get(name);
    if (found) matches.push({ kind: 'envelope', value: found.decl, origin: found });
  }
  if (kind === null || kind === 'map') {
    const found = mod.maps.get(name);
    if (found) matches.push({ kind: 'map', value: found.decl, origin: found });
  }
  if (kind === null || kind === 'map_template') {
    const found = mod.mapTemplates.get(name);
    if (found) matches.push({ kind: 'map_template', value: found.decl, origin: found });
  }
  if (kind === null || kind === 'procedure') {
    const found = mod.procedures.get(name);
    if (found) matches.push({ kind: 'procedure', value: found.decl, origin: found });
  }
  if (kind === null || kind === 'pulse') {
    const found = mod.pulses.get(name);
    if (found) matches.push({ kind: 'pulse', value: found.decl, origin: found });
  }
  if (kind === null || kind === 'vote') {
    const found = mod.votes.get(name);
    if (found) matches.push({ kind: 'vote', value: found.decl, origin: found });
  }

  if (matches.length === 0) {
    const kindNote = kind ? `${kind} ` : '';
    throw new FbwError('E_UNKNOWN_REF', `Imported symbol ${kindNote}"${name}" was not found`, loc);
  }
  if (matches.length > 1) {
    throw new FbwError(
      'E_TEMPLATE_ERROR',
      `Imported symbol "${name}" matches multiple declaration kinds (${matches.map((m) => m.kind).join(', ')}); specify the kind explicitly`,
      loc
    );
  }
  const single = matches[0];
  if (!single) {
    throw new FbwError('E_UNKNOWN_REF', `Imported symbol "${name}" was not found`, loc);
  }
  return single;
}

function addTracked<T extends { readonly name: string; readonly loc: SourceLoc }>(
  map: Map<string, TrackedDecl<T>>,
  kindLabel: string,
  decl: T,
  origin: OriginIdentity,
  errorLoc: SourceLoc
): void {
  const existing = map.get(decl.name);
  if (existing) {
    // Allow diamond re-import ONLY when canonical originFile + original originName match exactly
    if (existing.originFile === origin.originFile && existing.originName === origin.originName) {
      return;
    }
    throw new FbwError(
      'E_DUPLICATE_DECL',
      `Duplicate ${kindLabel} "${decl.name}" (conflicts with "${existing.originName}" from ${existing.originFile})`,
      errorLoc
    );
  }
  map.set(decl.name, { decl, originFile: origin.originFile, originName: origin.originName });
}

/**
 * Recursively loads a .fbw file and all of its `use` imports while enforcing
 * strict repository-root realpath containment, `.fbw` resolved extension,
 * acyclicity, transitive max depth, canonical diamond deduplication, and
 * lexical `map ... from <template>(...)` instantiation.
 */
export function loadProgramFile(filePath: string, opts: LoadProgramOptions = {}): LoadedProgram {
  const absEntry = path.resolve(filePath);
  if (!fs.existsSync(absEntry)) {
    throw new FbwError('E_UNKNOWN_REF', `File "${filePath}" was not found`, { file: absEntry, line: 1, col: 1 });
  }
  const realEntry = fs.realpathSync(absEntry);
  const realRepoRoot = fs.realpathSync(path.resolve(opts.repoRoot ?? path.dirname(realEntry)));
  const maxDepth = opts.maxDepth ?? MAX_IMPORT_DEPTH;

  const memo = new Map<string, InternalLoadedModule>();

  function loadRec(realFile: string, stack: readonly string[], importLoc: SourceLoc | null): InternalLoadedModule {
    const cycleIdx = stack.indexOf(realFile);
    if (cycleIdx !== -1) {
      const chain = [...stack.slice(cycleIdx), realFile]
        .map((p) => path.relative(realRepoRoot, p) || path.basename(p))
        .join(' -> ');
      throw new FbwError('E_IMPORT_CYCLE', `Circular use import detected: ${chain}`, importLoc);
    }
    if (stack.length > maxDepth) {
      throw new FbwError(
        'E_IMPORT_CYCLE',
        `Import depth exceeded maximum of ${maxDepth} while loading "${path.relative(realRepoRoot, realFile)}"`,
        importLoc
      );
    }

    const cached = memo.get(realFile);
    if (cached) {
      if (stack.length + cached.maxSubtreeDepth > maxDepth) {
        throw new FbwError(
          'E_IMPORT_CYCLE',
          `Import depth (${stack.length + cached.maxSubtreeDepth}) exceeded maximum of ${maxDepth} while loading "${path.relative(realRepoRoot, realFile)}"`,
          importLoc
        );
      }
      return cached;
    }

    const src = fs.readFileSync(realFile, 'utf8');
    const parsed = parseSource(src, realFile);
    const nextStack = [...stack, realFile];

    const sourceFiles = new Set<string>([realFile]);
    const envelopes = new Map<string, TrackedDecl<EnvelopeAst>>();
    const maps = new Map<string, TrackedDecl<MapAst>>();
    const mapTemplates = new Map<string, TrackedDecl<MapTemplateAst>>();
    const procedures = new Map<string, TrackedDecl<ProcedureAst>>();
    const pulses = new Map<string, TrackedDecl<PulseAst>>();
    const votes = new Map<string, TrackedDecl<VoteAst>>();

    // 1. Register local non-instantiated declarations first with canonical origin
    for (const e of parsed.envelopes) addTracked(envelopes, 'envelope', e, { originFile: realFile, originName: e.name }, e.loc);
    for (const m of parsed.maps) addTracked(maps, 'map', m, { originFile: realFile, originName: m.name }, m.loc);
    for (const t of parsed.mapTemplates) addTracked(mapTemplates, 'map_template', t, { originFile: realFile, originName: t.name }, t.loc);
    for (const p of parsed.procedures) addTracked(procedures, 'procedure', p, { originFile: realFile, originName: p.name }, p.loc);
    for (const pu of parsed.pulses) addTracked(pulses, 'pulse', pu, { originFile: realFile, originName: pu.name }, pu.loc);
    for (const v of parsed.votes) addTracked(votes, 'vote', v, { originFile: realFile, originName: v.name }, v.loc);

    let maxChildSubtree = -1;

    // 2. Resolve all `use` imports in declaration order, propagating canonical origin identities
    for (const imp of parsed.imports) {
      mergeImport(imp);
    }

    function mergeImport(imp: UseImportAst): void {
      const targetReal = resolveContainedImportPath(imp.path, realFile, realRepoRoot, imp.loc);
      const child = loadRec(targetReal, nextStack, imp.loc);
      if (child.maxSubtreeDepth > maxChildSubtree) maxChildSubtree = child.maxSubtreeDepth;
      for (const sf of child.program.sourceFiles) sourceFiles.add(sf);

      const bindName = (orig: string): string => (imp.alias ? `${imp.alias}.${orig}` : orig);

      if (imp.items !== null) {
        for (const item of imp.items) {
          const resolved = lookupSymbolInModule(child, item.name, item.kind, item.loc);
          const localName = item.alias ?? item.name;
          if (resolved.kind === 'envelope') {
            addTracked(envelopes, 'envelope', renameEnvelope(resolved.value, localName), resolved.origin, item.loc);
          } else if (resolved.kind === 'map') {
            addTracked(maps, 'map', renameMap(resolved.value, localName), resolved.origin, item.loc);
          } else if (resolved.kind === 'map_template') {
            addTracked(mapTemplates, 'map_template', renameMapTemplate(resolved.value, localName), resolved.origin, item.loc);
          } else if (resolved.kind === 'procedure') {
            addTracked(procedures, 'procedure', renameProcedure(resolved.value, localName), resolved.origin, item.loc);
          } else if (resolved.kind === 'pulse') {
            addTracked(pulses, 'pulse', renamePulse(resolved.value, localName), resolved.origin, item.loc);
          } else if (resolved.kind === 'vote') {
            addTracked(votes, 'vote', renameVote(resolved.value, localName), resolved.origin, item.loc);
          }
        }
        return;
      }

      // Whole-module import (bare or aliased) — imports reusable declarations, NOT transitive flights
      for (const entry of child.envelopes.values()) {
        addTracked(envelopes, 'envelope', renameEnvelope(entry.decl, bindName(entry.decl.name)), entry, imp.loc);
      }
      for (const entry of child.mapTemplates.values()) {
        addTracked(mapTemplates, 'map_template', renameMapTemplate(entry.decl, bindName(entry.decl.name)), entry, imp.loc);
      }
      for (const entry of child.maps.values()) {
        addTracked(maps, 'map', renameMap(entry.decl, bindName(entry.decl.name)), entry, imp.loc);
      }
      for (const entry of child.procedures.values()) {
        addTracked(procedures, 'procedure', renameProcedure(entry.decl, bindName(entry.decl.name)), entry, imp.loc);
      }
      for (const entry of child.pulses.values()) {
        addTracked(pulses, 'pulse', renamePulse(entry.decl, bindName(entry.decl.name)), entry, imp.loc);
      }
      for (const entry of child.votes.values()) {
        addTracked(votes, 'vote', renameVote(entry.decl, bindName(entry.decl.name)), entry, imp.loc);
      }
    }

    // 3. Hygienically instantiate this module's own `map ... from <template>(...)` in its lexical scope
    if (parsed.mapInstantiations.length > 0) {
      const instantiated = instantiateMaps({
        maps: [],
        mapTemplates: [...mapTemplates.values()].map((x) => x.decl),
        mapInstantiations: parsed.mapInstantiations,
      });
      for (const m of instantiated) {
        addTracked(maps, 'map', m, { originFile: realFile, originName: m.name }, m.loc);
      }
    }

    // Preserve local-first map ordering so locally instantiated `map ... from` declarations precede imported maps
    const orderedMaps = new Map<string, TrackedDecl<MapAst>>();
    for (const [k, v] of maps) {
      if (v.originFile === realFile) orderedMaps.set(k, v);
    }
    for (const [k, v] of maps) {
      if (v.originFile !== realFile) orderedMaps.set(k, v);
    }

    // 4. Bind each locally declared procedure's lexical closure (pulses, votes, maps from this module,
    // excluding names shadowed by proc.params) so aliased or selective imports stay hygienic.
    const modulePulses = [...pulses.values()].map((x) => x.decl);
    const moduleVotes = [...votes.values()].map((x) => x.decl);
    const moduleMaps = [...orderedMaps.values()].map((x) => x.decl);
    for (const localProc of parsed.procedures) {
      const paramSet = new Set(localProc.params);
      const tracked = procedures.get(localProc.name);
      if (tracked && tracked.originFile === realFile && tracked.originName === localProc.name) {
        const boundProc: ProcedureAst = {
          ...tracked.decl,
          lexicalScope: {
            pulses: modulePulses.filter((p) => !paramSet.has(p.name)),
            votes: moduleVotes.filter((v) => !paramSet.has(v.name)),
            maps: moduleMaps.filter((m) => !paramSet.has(m.name)),
          },
        };
        procedures.set(localProc.name, { ...tracked, decl: boundProc });
      }
    }

    const maxSubtreeDepth = maxChildSubtree >= 0 ? maxChildSubtree + 1 : 0;
    const program: LoadedProgram = {
      imports: parsed.imports,
      envelopes: [...envelopes.values()].map((x) => x.decl),
      maps: [...orderedMaps.values()].map((x) => x.decl),
      mapTemplates: [...mapTemplates.values()].map((x) => x.decl),
      mapInstantiations: [],
      procedures: [...procedures.values()].map((x) => x.decl),
      pulses: [...pulses.values()].map((x) => x.decl),
      votes: [...votes.values()].map((x) => x.decl),
      flights: parsed.flights,
      sourceFiles: [...sourceFiles],
    };

    const record: InternalLoadedModule = {
      program,
      maxSubtreeDepth,
      envelopes,
      maps: orderedMaps,
      mapTemplates,
      procedures,
      pulses,
      votes,
    };
    memo.set(realFile, record);
    return record;
  }

  return loadRec(realEntry, [], null).program;
}

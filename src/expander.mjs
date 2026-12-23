import { makeDiagnostic } from './errors.mjs';
import { isEmptyOrDotPath, isUnsafeRepoPath, listRepoFiles, matchGlob, normalizePosix } from './globs.mjs';

/**
 * Pure Phase-1 generative expander with recursive memoized reference resolution
 * and cycle detection across both static lanes and generative lane groups.
 */
export function expandFlight(flightAst, repoRoot) {
  const diagnostics = [];
  const staticLaneAstMap = new Map();
  const seenGroupNames = new Set();
  const groupOwnsMap = new Map();
  const groupMembers = new Map();
  const resolvedOwns = new Map();
  const visitingOwns = new Set();
  const cycleReported = new Set();

  // Pass 1: register static lane ASTs and check duplicate names
  for (const l of flightAst.lanes) {
    if (staticLaneAstMap.has(l.name)) {
      diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Duplicate lane declaration "${l.name}"`, l.loc));
      continue;
    }
    staticLaneAstMap.set(l.name, l);
  }

  // Expand generative lane groups deterministically (literal & static-ref owns)
  const repoFiles = flightAst.laneGroups.some((g) => g.source.kind === 'glob')
    ? listRepoFiles(repoRoot)
    : [];

  const rawGroupLanes = [];
  const groupLaneAstMap = new Map();

  for (const g of flightAst.laneGroups) {
    if (seenGroupNames.has(g.name) || staticLaneAstMap.has(g.name)) {
      diagnostics.push(makeDiagnostic('E_DUPLICATE_DECL', `Duplicate lane group or conflicting name "${g.name}"`, g.loc));
    }
    seenGroupNames.add(g.name);

    if (g.source.kind === 'glob' && g.source.max !== null && (!Number.isInteger(g.source.max) || g.source.max < 1)) {
      diagnostics.push(
        makeDiagnostic('E_UNBOUNDED_LOOP', `Generative lane group "${g.name}" max must be an integer >= 1 (got ${g.source.max})`, g.loc)
      );
    }

    let matches = [];
    if (g.source.kind === 'glob') {
      if (isEmptyOrDotPath(g.source.pattern) || isUnsafeRepoPath(g.source.pattern)) {
        diagnostics.push(
          makeDiagnostic('E_LOCK_VIOLATION', `Generative lane group "${g.name}" glob pattern "${g.source.pattern}" is empty, bare ".", absolute, or escapes repository root`, g.loc)
        );
      }
      matches = repoFiles.filter((fp) => matchGlob(g.source.pattern, fp));
      if (g.source.max !== null && g.source.max >= 1 && matches.length > g.source.max) {
        matches = matches.slice(0, g.source.max);
      }
      if (matches.length === 0 && !g.source.allowEmpty) {
        diagnostics.push(
          makeDiagnostic(
            'E_EMPTY_EXPANSION',
            `Generative lane group "${g.name}" matched 0 files for glob "${g.source.pattern}"`,
            g.loc
          )
        );
      }
    } else if (g.source.kind === 'list') {
      for (const item of g.source.items) {
        if (isEmptyOrDotPath(item) || isUnsafeRepoPath(item)) {
          diagnostics.push(
            makeDiagnostic('E_LOCK_VIOLATION', `Generative lane group "${g.name}" list entry "${item}" is empty, bare ".", absolute, or escapes repository root`, g.loc)
          );
        }
      }
      matches = g.source.items.map(normalizePosix);
      if (matches.length === 0) {
        diagnostics.push(
          makeDiagnostic('E_EMPTY_EXPANSION', `Generative lane group "${g.name}" has an empty list`, g.loc)
        );
      }
    }

    const members = [];
    matches.forEach((filePath, idx) => {
      const name = `${g.name}[${idx}]`;
      const entry = {
        name,
        group: g,
        bindVar: g.bindVar,
        boundPath: filePath,
        owns: g.template.owns,
        reads: g.template.reads,
        loc: g.loc,
      };
      groupLaneAstMap.set(name, entry);
      rawGroupLanes.push(entry);
      members.push(name);
    });

    groupMembers.set(g.name, {
      members,
      source: g.source,
      matchedCount: matches.length,
    });
  }

  function resolveOwnsOf(name) {
    if (resolvedOwns.has(name)) return resolvedOwns.get(name);
    const ast = staticLaneAstMap.get(name) ?? groupLaneAstMap.get(name);
    if (!ast) return null;

    if (visitingOwns.has(name)) {
      if (!cycleReported.has(name)) {
        cycleReported.add(name);
        diagnostics.push(
          makeDiagnostic('E_UNBOUNDED_LOOP', `Cyclic ownership reference detected involving lane "${name}"`, ast.loc)
        );
      }
      return [];
    }

    visitingOwns.add(name);
    const out = [];
    const bindVar = ast.bindVar ?? null;
    const boundPath = ast.boundPath ?? null;

    for (const r of ast.owns) {
      if (r.kind === 'literal') {
        if (isEmptyOrDotPath(r.value) || isUnsafeRepoPath(r.value)) {
          diagnostics.push(
            makeDiagnostic('E_LOCK_VIOLATION', `Lane "${name}" owns path "${r.value}" is empty, bare ".", absolute, or escapes repository root`, r.loc ?? ast.loc)
          );
        }
        out.push(normalizePosix(r.value));
      } else if (bindVar && r.value === bindVar) {
        out.push(normalizePosix(boundPath));
      } else if (groupMembers.has(r.value)) {
        const gm = groupMembers.get(r.value);
        for (const mem of gm.members) {
          const memOwns = resolveOwnsOf(mem);
          if (memOwns) out.push(...memOwns);
        }
      } else if (staticLaneAstMap.has(r.value) || groupLaneAstMap.has(r.value)) {
        const target = resolveOwnsOf(r.value);
        if (target) out.push(...target);
      } else {
        out.push(`__UNRESOLVED_REF__:${r.value}`);
      }
    }

    visitingOwns.delete(name);
    const uniq = [...new Set(out)];
    resolvedOwns.set(name, uniq);
    return uniq;
  }

  // Pass 2: resolve all owns recursively (handles forward chains and detects cycles)
  for (const l of flightAst.lanes) {
    resolveOwnsOf(l.name);
  }
  for (const gEntry of rawGroupLanes) {
    resolveOwnsOf(gEntry.name);
  }
  for (const [gName, gm] of groupMembers.entries()) {
    const all = [];
    for (const mem of gm.members) {
      const owns = resolvedOwns.get(mem) ?? [];
      all.push(...owns.filter((o) => !o.startsWith('__UNRESOLVED_REF__:')));
    }
    groupOwnsMap.set(gName, [...new Set(all)]);
  }

  function resolveRefList(refs, bindVar = null, boundPath = null, loc = null, laneName = '') {
    const out = [];
    for (const r of refs) {
      if (r.kind === 'literal') {
        if (isEmptyOrDotPath(r.value) || isUnsafeRepoPath(r.value)) {
          diagnostics.push(
            makeDiagnostic('E_LOCK_VIOLATION', `Lane "${laneName}" reads path "${r.value}" is empty, bare ".", absolute, or escapes repository root`, r.loc ?? loc)
          );
        }
        out.push(normalizePosix(r.value));
      } else if (bindVar && r.value === bindVar) {
        out.push(normalizePosix(boundPath));
      } else if (groupOwnsMap.has(r.value)) {
        out.push(...groupOwnsMap.get(r.value));
      } else if (resolvedOwns.has(r.value)) {
        out.push(...resolvedOwns.get(r.value).filter((o) => !o.startsWith('__UNRESOLVED_REF__:')));
      } else {
        out.push(`__UNRESOLVED_REF__:${r.value}`);
      }
    }
    return [...new Set(out)];
  }

  // Pass 3: finalize concrete lanes with resolved owns & reads
  const staticLanes = [];
  for (const l of flightAst.lanes) {
    if (!staticLaneAstMap.has(l.name)) continue;
    staticLanes.push({
      name: l.name,
      agent: l.agent,
      family: l.family ?? 'default',
      owns: resolvedOwns.get(l.name) ?? [],
      reads: resolveRefList(l.reads, null, null, l.loc, l.name),
      budgetUsd: l.budgetUsd,
      cmd: l.cmd,
      expandedFrom: null,
      boundPath: null,
      loc: l.loc,
    });
  }

  for (const gEntry of rawGroupLanes) {
    const g = gEntry.group;
    staticLanes.push({
      name: gEntry.name,
      agent: g.template.agent,
      family: g.template.family ?? 'default',
      owns: resolvedOwns.get(gEntry.name) ?? [],
      reads: resolveRefList(g.template.reads, g.bindVar, gEntry.boundPath, g.loc, gEntry.name),
      budgetUsd: g.template.budgetUsd,
      cmd: g.template.cmd,
      expandedFrom: g.name,
      boundPath: gEntry.boundPath,
      loc: g.loc,
    });
  }

  return {
    flight: {
      ...flightAst,
      expandedLanes: staticLanes,
      groupMembers,
    },
    diagnostics,
  };
}

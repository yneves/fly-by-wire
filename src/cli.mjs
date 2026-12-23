import fs from 'node:fs';
import path from 'node:path';
import { unifyEnvelopes } from './checker.mjs';
import { FbwError, formatDiagnostics } from './errors.mjs';
import { exportSmtLib2, exportTlaPlus } from './exporters.mjs';
import { globsMayOverlap, isEmptyOrDotPath, isUnsafeRepoPath, normalizePosix } from './globs.mjs';
import { compileFlightFile, validateCompiledIr, verifyIrHash } from './ir.mjs';
import { checkMap, groundMapToRepo } from './map.mjs';
import { parseSource } from './parser.mjs';
import { proveFlight } from './prover.mjs';
import { readFlightLog } from './recorder.mjs';
import { runFlight } from './runtime.mjs';
import { renderTrace } from './trace.mjs';

function parseCliArgs(argv) {
  const cmd = argv[2] ?? 'help';
  const positional = [];
  const opts = {
    envelope: null,
    map: null,
    repo: process.cwd(),
    out: null,
    tlaDir: null,
    smtOut: null,
    adapter: 'shell',
    logDir: null,
    noSoak: false,
    applyToRepo: false,
    enforceStale: false,
    strictMap: false,
    requireProof: false,
    json: false,
  };

  const requireValue = (flag, idx) => {
    const v = argv[idx + 1];
    if (v === undefined || v.startsWith('-')) {
      throw new FbwError('E_CLI', `Flag "${flag}" requires a value`);
    }
    return v;
  };

  for (let i = 3; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--envelope' || a === '-e') { opts.envelope = requireValue(a, i); i += 1; }
    else if (a === '--map' || a === '-m') { opts.map = requireValue(a, i); i += 1; }
    else if (a === '--repo' || a === '-r') { opts.repo = requireValue(a, i); i += 1; }
    else if (a === '--out' || a === '-o') { opts.out = requireValue(a, i); i += 1; }
    else if (a === '--tla') { opts.tlaDir = requireValue(a, i); i += 1; }
    else if (a === '--smt') { opts.smtOut = requireValue(a, i); i += 1; }
    else if (a === '--adapter' || a === '-a') { opts.adapter = requireValue(a, i); i += 1; }
    else if (a === '--log') { opts.logDir = requireValue(a, i); i += 1; }
    else if (a === '--no-soak') opts.noSoak = true;
    else if (a === '--apply') opts.applyToRepo = true;
    else if (a === '--enforce-stale') opts.enforceStale = true;
    else if (a === '--strict-map' || a === '--strict') opts.strictMap = true;
    else if (a === '--require-proof') opts.requireProof = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') return { cmd: 'help', positional, opts };
    else if (a.startsWith('-')) throw new FbwError('E_CLI', `Unknown flag "${a}"`);
    else positional.push(a);
  }

  if (opts.adapter !== 'shell' && opts.adapter !== 'dry-run') {
    throw new FbwError('E_CLI', `Unknown adapter "${opts.adapter}" (expected "shell" or "dry-run")`);
  }

  return { cmd, positional, opts };
}

function loadAuthoritativeMap(mapPath, expectedName = null, loc = null) {
  const absMap = path.resolve(mapPath);
  const parsedMap = parseSource(fs.readFileSync(absMap, 'utf8'), absMap);
  if (parsedMap.maps.length === 0) {
    throw new FbwError('E_SYNTAX', `Expected at least 1 map block in ${absMap}`, { file: absMap, line: 1, col: 1 });
  }
  const mapAst = expectedName
    ? (parsedMap.maps.find((m) => m.name === expectedName) ?? null)
    : parsedMap.maps[0];
  if (!mapAst) {
    throw new FbwError(
      'E_UNKNOWN_REF',
      `Map "${expectedName}" was not found in authoritative ${absMap}`,
      loc ?? { file: absMap, line: 1, col: 1 }
    );
  }
  const checked = checkMap(mapAst);
  if (!checked.ok) {
    throw new FbwError(checked.diagnostics[0].code, checked.diagnostics[0].message, checked.diagnostics[0], checked.diagnostics);
  }
  return checked.compiledMap;
}

function loadFlightOrIr(targetPath, opts) {
  const abs = path.resolve(targetPath);
  const raw = fs.readFileSync(abs, 'utf8');
  if (abs.endsWith('.json') || raw.trimStart().startsWith('{')) {
    const ir = JSON.parse(raw);
    verifyIrHash(ir);
    const irDiags = [];
    const loc = { file: abs, line: 1, col: 1 };
    for (const lk of ir.envelope?.locks ?? []) {
      if (isEmptyOrDotPath(lk) || isUnsafeRepoPath(lk)) {
        irDiags.push({ code: 'E_LOCK_VIOLATION', severity: 'error', message: `Compiled IR lock path "${lk}" is empty, bare ".", absolute, or escapes repository root`, ...loc });
      }
    }
    for (const lane of ir.lanes) {
      for (const ref of [...(lane.owns ?? []), ...(lane.reads ?? [])]) {
        if (isEmptyOrDotPath(ref) || isUnsafeRepoPath(ref)) {
          irDiags.push({ code: 'E_LOCK_VIOLATION', severity: 'error', message: `Compiled IR lane "${lane.name}" path "${ref}" is empty, bare ".", absolute, or escapes repository root`, ...loc });
        }
      }
    }
    for (const bar of ir.bars) {
      if (bar.wake?.distill !== null && bar.wake?.distill !== undefined) {
        if (isEmptyOrDotPath(bar.wake.distill) || isUnsafeRepoPath(bar.wake.distill)) {
          irDiags.push({ code: 'E_LOCK_VIOLATION', severity: 'error', message: `Compiled IR bar ${bar.number} wake distill path "${bar.wake.distill}" is empty, bare ".", absolute, or escapes repository root`, ...loc });
        } else {
          const normDistill = normalizePosix(bar.wake.distill);
          for (const lk of ir.envelope?.locks ?? []) {
            const normLk = normalizePosix(lk);
            if (normLk && (globsMayOverlap(normDistill, normLk) || globsMayOverlap(`${normDistill}/**`, normLk))) {
              irDiags.push({ code: 'E_LOCK_VIOLATION', severity: 'error', message: `Compiled IR bar ${bar.number} wake distill path "${bar.wake.distill}" overlaps locked path "${normLk}"`, ...loc });
            }
          }
        }
      }
    }
    if (irDiags.length > 0) {
      throw new FbwError(irDiags[0].code, irDiags[0].message, irDiags[0], irDiags);
    }
    if (opts.envelope) {
      const absEnv = path.resolve(opts.envelope);
      const parsedEnv = parseSource(fs.readFileSync(absEnv, 'utf8'), absEnv);
      if (parsedEnv.envelopes.length === 0) {
        throw new FbwError('E_SYNTAX', `Expected at least 1 envelope block in ${absEnv}`, { file: absEnv, line: 1, col: 1 });
      }
      let repoEnv;
      if (ir.envelope?.name && ir.envelope.name !== 'default') {
        repoEnv = parsedEnv.envelopes.find((e) => e.name === ir.envelope.name) ?? null;
        if (!repoEnv) {
          throw new FbwError(
            'E_UNKNOWN_REF',
            `Compiled IR references envelope "${ir.envelope.name}" which was not found in authoritative ${absEnv}`,
            loc
          );
        }
      } else {
        repoEnv = parsedEnv.envelopes[0];
      }
      const diags = [];
      unifyEnvelopes(repoEnv, ir.envelope, diags, loc);

      if (repoEnv.budgetUsd !== null && repoEnv.budgetUsd !== undefined) {
        if (ir.envelope.budgetUsd === null || ir.envelope.budgetUsd === undefined) {
          diags.push({
            code: 'E_ENVELOPE_WEAKENED',
            severity: 'error',
            message: `Compiled IR lacks budget cap required by envelope "${repoEnv.name}" (budget <= $${repoEnv.budgetUsd.toFixed(2)})`,
            ...loc,
          });
        }
        const totalLaneBudget = ir.lanes.reduce((sum, l) => sum + (typeof l.budgetUsd === 'number' ? l.budgetUsd : 0), 0);
        if (totalLaneBudget > repoEnv.budgetUsd + 1e-9) {
          diags.push({
            code: 'E_ENVELOPE_WEAKENED',
            severity: 'error',
            message: `Compiled IR total lane budgets ($${totalLaneBudget.toFixed(2)}) exceed envelope budget <= $${repoEnv.budgetUsd.toFixed(2)}`,
            ...loc,
          });
        }
      }

      if (repoEnv.staleFreezeMs !== null && repoEnv.staleFreezeMs !== undefined && !ir.envelope.staleExplicit) {
        diags.push({
          code: 'E_ENVELOPE_WEAKENED',
          severity: 'error',
          message: `Compiled IR does not enforce stale <= ${repoEnv.staleFreezeMs}ms required by envelope "${repoEnv.name}"`,
          ...loc,
        });
      }

      const requiredLocks = (repoEnv.locks ?? []).map(normalizePosix);
      const irLocks = (ir.envelope?.locks ?? []).map(normalizePosix);
      for (const lk of requiredLocks) {
        if (!irLocks.includes(lk)) {
          diags.push({ code: 'E_ENVELOPE_WEAKENED', severity: 'error', message: `Compiled IR is missing required envelope lock "${lk}"`, ...loc });
        }
      }
      for (const lane of ir.lanes) {
        for (const owned of lane.owns ?? []) {
          const normOwned = normalizePosix(owned);
          for (const lk of requiredLocks) {
            if (globsMayOverlap(normOwned, lk)) {
              diags.push({
                code: 'E_LOCK_VIOLATION',
                severity: 'error',
                message: `Compiled IR lane "${lane.name}" owns "${normOwned}" which overlaps locked path "${lk}"`,
                ...loc,
              });
            }
          }
        }
      }
      for (const bar of ir.bars) {
        if (bar.wake?.distill !== null && bar.wake?.distill !== undefined) {
          const normDistill = normalizePosix(bar.wake.distill);
          for (const lk of requiredLocks) {
            if (globsMayOverlap(normDistill, lk) || globsMayOverlap(`${normDistill}/**`, lk)) {
              diags.push({
                code: 'E_LOCK_VIOLATION',
                severity: 'error',
                message: `Compiled IR bar ${bar.number} wake distill path "${bar.wake.distill}" overlaps required envelope lock "${lk}"`,
                ...loc,
              });
            }
          }
        }
      }
      if (diags.length > 0) {
        throw new FbwError(diags[0].code, diags[0].message, diags[0], diags);
      }
    }

    let authoritativeMap = ir.map ?? null;
    if (opts.map) {
      authoritativeMap = loadAuthoritativeMap(opts.map, ir.destination?.mapName ?? ir.map?.name ?? null, loc);
    }

    // Re-verify ALL static preflight invariants & authoritative map constraints on compiled IR!
    validateCompiledIr(ir, opts.map ? authoritativeMap : null, loc);

    return { ir, compiledMap: authoritativeMap };
  }
  const ir = compileFlightFile(abs, {
    envelopePath: opts.envelope,
    mapPath: opts.map,
    repoRoot: opts.repo,
    prove: Boolean(opts.prove || opts.requireProof),
    allowRefuted: Boolean(opts.allowRefuted),
    strictMap: Boolean(opts.strictMap),
  });
  return { ir, compiledMap: ir.map ?? null };
}

function formatProofReport(proof) {
  const lines = [];
  lines.push(`PROOF ${proof.status}  flight=${proof.flight}  ir=${proof.irHash.slice(0, 12)}  proof=${proof.proofHash.slice(0, 12)}`);
  if (proof.mapName) {
    lines.push(`  map=${proof.mapName} (${proof.mapHash.slice(0, 12)})  destination=${proof.destination ?? 'none'}`);
  }
  lines.push(
    `  states=${proof.bounds.statesExplored}  maxSteps=${proof.bounds.maxSteps ?? '?'}  maxLaneAttempts=${proof.bounds.maxLaneAttempts ?? '?'}  worstCaseCost=$${proof.bounds.worstCaseCostUsd !== null ? proof.bounds.worstCaseCostUsd.toFixed(2) : '?'}` +
      (proof.bounds.envelopeBudgetUsd !== null ? ` / $${proof.bounds.envelopeBudgetUsd.toFixed(2)}` : '')
  );
  lines.push('-'.repeat(72));
  for (const t of proof.theorems) {
    lines.push(`  [${t.status.padEnd(12)}] ${t.id}`);
    lines.push(`                 ${t.formula}`);
    lines.push(`                 ${t.evidence}`);
  }
  if (proof.witnessTrace?.length > 0 && proof.status === 'PROVEN') {
    lines.push('-'.repeat(72));
    lines.push('  Shortest witness to LANDED:');
    for (const step of proof.witnessTrace) lines.push(`    -> ${step}`);
  }
  if (proof.counterexamples?.length > 0) {
    lines.push('-'.repeat(72));
    lines.push('  Counterexamples:');
    for (const cx of proof.counterexamples) {
      lines.push(`    ! ${cx.theorem}: ${cx.reason}`);
      for (const step of cx.trace ?? []) lines.push(`        ${step}`);
    }
  }
  return lines.join('\n');
}

function printHelp() {
  console.log(`fbw — Fly-by-Wire Progression Language Compiler, Prover & Conductor Runtime

Usage:
  fbw map-check <map.fbw> [--repo <dir>] [--strict] [--json]
  fbw prove     <flight.fbw|ir.json> [--map <map.fbw>] [--envelope <env.fbw>] [--repo <dir>] [--strict-map] [--out <proof.json>] [--tla <dir>] [--smt <file.smt2>] [--json]
  fbw check     <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--json]
  fbw compile   <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--out <ir.json>]
  fbw run       <flight.fbw|ir.json> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--adapter shell|dry-run] [--log <dir>] [--no-soak] [--apply] [--enforce-stale] [--strict-map] [--require-proof] [--json]
  fbw trace     <flight-log.ndjson>`);
}

export async function main(argv = process.argv) {
  let opts = { json: argv.includes('--json') };
  try {
    const parsed = parseCliArgs(argv);
    const { cmd, positional } = parsed;
    opts = parsed.opts;

    if (cmd === 'help' || !positional[0]) {
      printHelp();
      return cmd === 'help' ? 0 : 1;
    }

    if (cmd === 'map-check') {
      const absMap = path.resolve(positional[0]);
      const parsedMap = parseSource(fs.readFileSync(absMap, 'utf8'), absMap);
      if (parsedMap.maps.length === 0) {
        throw new FbwError('E_SYNTAX', `Expected at least 1 map block in ${absMap}`, { file: absMap, line: 1, col: 1 });
      }
      const results = [];
      const allDiags = [];
      for (const mAst of parsedMap.maps) {
        const checked = checkMap(mAst);
        if (!checked.ok) {
          allDiags.push(...checked.diagnostics);
          results.push({ ok: false, map: mAst.name, diagnostics: checked.diagnostics });
          continue;
        }
        const ground = groundMapToRepo(checked.compiledMap, opts.repo, { strict: opts.strictMap });
        if (!ground.ok) allDiags.push(...ground.diagnostics);
        results.push({
          ok: ground.ok,
          map: checked.compiledMap.name,
          mapHash: checked.compiledMap.mapHash,
          zones: checked.compiledMap.zones.length,
          beacons: checked.compiledMap.beacons.length,
          grounding: ground,
        });
      }
      const allOk = allDiags.length === 0;
      if (opts.json) {
        const primary = results[0];
        console.log(
          JSON.stringify(
            results.length === 1
              ? { ...primary, ok: allOk }
              : { ok: allOk, maps: results, diagnostics: allDiags },
            null,
            2
          )
        );
      } else {
        for (const r of results) {
          if (r.grounding) {
            console.log(
              `MAP ${r.ok ? 'OK' : 'DRIFT'}  map=${r.map}  zones=${r.zones}  beacons=${r.beacons}  files=${r.grounding.matchedFileCount}  edges=${r.grounding.observedEdges.length}  undeclared=${r.grounding.undeclaredEdges.length}  hash=${r.mapHash.slice(0, 12)}`
            );
          } else {
            console.log(`MAP INVALID  map=${r.map}`);
          }
        }
        if (!allOk) console.error(formatDiagnostics(allDiags));
      }
      return allOk ? 0 : 1;
    }

    if (cmd === 'prove') {
      const { ir, compiledMap } = loadFlightOrIr(positional[0], { ...opts, prove: true, allowRefuted: true });
      const proof = proveFlight(ir, compiledMap, {
        repoRoot: compiledMap ? opts.repo : null,
        strictMap: opts.strictMap,
      });

      const exported = {};
      if (opts.tlaDir) {
        const tlaRes = exportTlaPlus(ir, compiledMap, proof, { repoRoot: compiledMap ? opts.repo : null, strictMap: opts.strictMap });
        const dir = path.resolve(opts.tlaDir);
        fs.mkdirSync(dir, { recursive: true });
        const tlaPath = path.join(dir, `${tlaRes.moduleName}.tla`);
        const cfgPath = path.join(dir, `${tlaRes.moduleName}.cfg`);
        fs.writeFileSync(tlaPath, tlaRes.tla, 'utf8');
        fs.writeFileSync(cfgPath, tlaRes.cfg, 'utf8');
        exported.tla = tlaPath;
        exported.cfg = cfgPath;
      }
      if (opts.smtOut) {
        const smt = exportSmtLib2(ir, compiledMap, proof, { repoRoot: compiledMap ? opts.repo : null, strictMap: opts.strictMap });
        const smtPath = path.resolve(opts.smtOut);
        fs.mkdirSync(path.dirname(smtPath), { recursive: true });
        fs.writeFileSync(smtPath, smt, 'utf8');
        exported.smt = smtPath;
      }
      if (opts.out) {
        const outPath = path.resolve(opts.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
        exported.proof = outPath;
      }

      if (opts.json) {
        console.log(JSON.stringify({ ...proof, ...(Object.keys(exported).length > 0 ? { exported } : {}) }, null, 2));
      } else {
        console.log(formatProofReport(proof));
        for (const [k, v] of Object.entries(exported)) console.log(`Exported ${k}: ${v}`);
      }
      return proof.status === 'PROVEN' ? 0 : 1;
    }

    if (cmd === 'check') {
      const ir = compileFlightFile(positional[0], {
        envelopePath: opts.envelope,
        mapPath: opts.map,
        repoRoot: opts.repo,
        prove: Boolean(opts.requireProof),
        strictMap: opts.strictMap,
      });
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, flight: ir.name, irHash: ir.irHash, lanes: ir.lanes.length, bars: ir.bars.length, expansions: ir.expansions, ...(ir.proof ? { proofStatus: ir.proof.status, proofHash: ir.proof.proofHash } : {}) }, null, 2));
      } else {
        console.log(
          `PREFLIGHT OK  flight=${ir.name}  lanes=${ir.lanes.length}  bars=${ir.bars.length}  ir=${ir.irHash.slice(0, 12)}` +
            (ir.proof ? `  proof=${ir.proof.status}:${ir.proof.proofHash.slice(0, 12)}` : '')
        );
      }
      return 0;
    }

    if (cmd === 'compile') {
      const ir = compileFlightFile(positional[0], {
        envelopePath: opts.envelope,
        mapPath: opts.map,
        repoRoot: opts.repo,
        prove: Boolean(opts.requireProof),
        strictMap: opts.strictMap,
      });
      const json = `${JSON.stringify(ir, null, 2)}\n`;
      if (opts.out) {
        const outPath = path.resolve(opts.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, json, 'utf8');
        console.log(`Compiled ${ir.name} -> ${outPath} (ir=${ir.irHash.slice(0, 12)})`);
      } else {
        process.stdout.write(json);
      }
      return 0;
    }

    if (cmd === 'run') {
      const { ir, compiledMap } = loadFlightOrIr(positional[0], opts);
      const result = await runFlight(ir, {
        repoRoot: opts.repo,
        compiledMap,
        strictMap: opts.strictMap,
        requireProof: opts.requireProof,
        adapter: opts.adapter,
        logDir: opts.logDir,
        noSoak: opts.noSoak,
        applyToRepo: opts.applyToRepo,
        enforceStale: opts.enforceStale,
      });
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(renderTrace(result.events));
        console.log(`Log: ${result.logPath}`);
      }
      return result.status === 'LANDED' ? 0 : 1;
    }

    if (cmd === 'trace') {
      const events = readFlightLog(path.resolve(positional[0]));
      console.log(renderTrace(events));
      return 0;
    }

    console.error(`Unknown subcommand "${cmd}"`);
    printHelp();
    return 1;
  } catch (err) {
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            error: err?.message ?? String(err),
            diagnostics: err?.diagnostics ?? [],
          },
          null,
          2
        )
      );
    } else if (err?.diagnostics) {
      console.error(formatDiagnostics(err.diagnostics));
    } else {
      console.error(err?.message ?? String(err));
    }
    return 1;
  }
}

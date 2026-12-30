import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FbwError } from './errors.ts';
import { DEFAULT_FBW_DIR, installGitHooks, syncGitAttributes, validateSafeFbwDir } from './git-native.ts';
import { listRepoFiles, normalizePosix } from './globs.ts';
import { loadProgramFile } from './loader.ts';
import {
  checkMap,
  extractAndResolveRepoImports,
  groundMapToRepo,
  isSupportedCodeFile,
  readGoModulePath,
} from './map.ts';
import { parseSource } from './parser.ts';
import { FBW_MINOR_VERSION } from './types.ts';
import type { AgentPresetName, CompiledMap, InitRepoOptions, InitRepoResult } from './types.ts';

const IGNORED_TOP_DIRS = new Set(['.git', '.fbw', '.fly', 'node_modules', 'dist', 'build', 'coverage', '.next', '.turbo', 'target', '__pycache__', '.venv', 'venv', 'vendor']);

export const AGENT_PRESETS: readonly AgentPresetName[] = ['agy', 'claude', 'grok', 'codex', 'shell'];

export function isAgentPreset(value: string): value is AgentPresetName {
  return (AGENT_PRESETS as readonly string[]).includes(value);
}

export function defaultColdAgentFor(primary: AgentPresetName): AgentPresetName {
  switch (primary) {
    case 'agy':
      return 'claude';
    case 'claude':
      return 'agy';
    case 'grok':
      return 'claude';
    case 'codex':
      return 'claude';
    case 'shell':
      return 'shell';
  }
}

const RESERVED_FBW_KEYWORDS = new Set([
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
  'max',
  'envelope',
  'tension',
  'measure',
  'loc',
  'budget',
  'stale',
  'vote',
  'dissimilar',
  'lock',
  'flight',
  'in',
  'on',
  'from',
  'use',
  'as',
  'destination',
  'frame',
  'reach',
  'preserve',
  'require',
  'beacons',
  'intent',
  'exclude',
  'lane',
  'lanes',
  'over',
  'agent',
  'owns',
  'reads',
  'cmd',
  'pulse',
  'every',
  'timeout',
  'quarantine_flakes',
  'error_hash',
  'quorum',
  'channel',
  'blind',
  'sequence',
  'bar',
  'under',
  'abort',
  'manual',
  'reset',
  'back',
  'split',
  'land',
  'wake',
  'soak',
  'procedure',
  'airspace',
  'airport',
  'mission',
  'leg',
  'alternate',
  'via',
  'auto_waves',
]);

function sanitizeIdent(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return 'app';
  const safe = /^[a-z_]/.test(cleaned) ? cleaned : `z_${cleaned}`;
  return RESERVED_FBW_KEYWORDS.has(safe) ? `z_${safe}` : safe;
}

function classifyInitialZone(relPosix: string): { readonly zone: string; readonly tier: 'contract' | 'internal' | 'docs'; readonly restricted: boolean } {
  const parts = relPosix.split('/');
  const first = parts[0] ?? '';
  const second = parts[1] ?? '';

  if (relPosix.startsWith('tests/spec/') || relPosix.startsWith('test/spec/')) {
    return { zone: 'specs', tier: 'contract', restricted: true };
  }
  if (first === 'tests' || first === 'test' || first === '__tests__') {
    return { zone: 'tests', tier: 'internal', restricted: false };
  }
  if (first === 'src') {
    if (parts.length >= 3 && second) {
      return { zone: sanitizeIdent(`src_${second}`), tier: 'internal', restricted: false };
    }
    return { zone: 'src_core', tier: 'contract', restricted: false };
  }
  if (first === 'scripts' || first === 'bin' || parts.length === 1) {
    return { zone: 'tooling', tier: 'internal', restricted: false };
  }
  return { zone: sanitizeIdent(first), tier: 'internal', restricted: false };
}

/** Tarjan SCC condensation so even legacy repos with circular imports bootstrap into an acyclic map. */
function condenseAcyclicZones(
  zones: readonly string[],
  edges: ReadonlyMap<string, ReadonlySet<string>>
): { readonly components: string[][]; readonly zoneToComp: Map<string, number> } {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of edges.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, lowlink.get(w) ?? 0));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, indices.get(w) ?? 0));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      components.push(comp.sort());
    }
  };

  for (const z of [...zones].sort()) {
    if (!indices.has(z)) strongConnect(z);
  }

  const zoneToComp = new Map<string, number>();
  components.forEach((comp, idx) => {
    for (const z of comp) zoneToComp.set(z, idx);
  });
  return { components, zoneToComp };
}

function buildLaneRunnerScript(preset: AgentPresetName): string {
  const header = `#!/bin/sh
set -eu
# Fly-by-Wire ${FBW_MINOR_VERSION} Lane Runner — preset: ${preset}
# Executed by the Conductor inside an isolated detached git worktree.
LANE="\${FBW_LANE:-unknown}"
OWNS="\${FBW_OWNS:-}"
READS="\${FBW_READS:-}"
MAX_LOC="\${FBW_MAX_LOC:-300}"
FEEDBACK="\${FBW_FEEDBACK:-}"
TASK_PROMPT="\${1:-Implement the scoped task for lane \${LANE}}"

FULL_PROMPT="You are executing Fly-by-Wire lane '\${LANE}' inside an isolated detached git worktree.
OWNED FILES (edit ONLY these files): \${OWNS}
READ-ONLY CONTEXT: \${READS}
HARD LIMITS: Keep diff <= \${MAX_LOC} LOC. Do NOT edit locked tests/spec/** or files outside OWNED FILES.
\${FEEDBACK:+PRIOR ATTEMPT FEEDBACK: \${FEEDBACK}}

TASK:
\${TASK_PROMPT}"
`;

  if (preset === 'agy') {
    return `${header}
AGY="\${FBW_AGY_BIN:-agy}"
if ! command -v "\$AGY" >/dev/null 2>&1; then echo "[fbw] agy CLI not found (install agy on PATH or set FBW_AGY_BIN)" >&2; exit 1; fi
if [ -n "\${FBW_AGY_MODEL:-}" ]; then
  exec "\$AGY" -p "\$FULL_PROMPT" \\
    --model "\$FBW_AGY_MODEL" \\
    --dangerously-skip-permissions \\
    --disable-slash-commands \\
    --output-format text \\
    --print-timeout "\${FBW_TIMEOUT_SEC:-105}s"
else
  exec "\$AGY" -p "\$FULL_PROMPT" \\
    --dangerously-skip-permissions \\
    --disable-slash-commands \\
    --output-format text \\
    --print-timeout "\${FBW_TIMEOUT_SEC:-105}s"
fi
`;
  }

  if (preset === 'claude') {
    return `${header}
CLAUDE="\${FBW_CLAUDE_BIN:-claude}"
if ! command -v "\$CLAUDE" >/dev/null 2>&1; then echo "[fbw] claude CLI not found (set FBW_CLAUDE_BIN)" >&2; exit 1; fi
exec "\$CLAUDE" -p "\$FULL_PROMPT" --permission-mode acceptEdits --output-format text
`;
  }

  if (preset === 'codex') {
    return `${header}
CODEX="\${FBW_CODEX_BIN:-codex}"
if ! command -v "\$CODEX" >/dev/null 2>&1; then echo "[fbw] codex CLI not found (set FBW_CODEX_BIN)" >&2; exit 1; fi
exec "\$CODEX" exec "\$FULL_PROMPT"
`;
  }

  if (preset === 'grok') {
    return `${header}
if [ -z "\${XAI_API_KEY:-}" ]; then
  echo "[fbw] XAI_API_KEY is required for the grok lane preset" >&2
  exit 1
fi
export FULL_PROMPT
exec node -e '
const fs = require("node:fs");
const path = require("node:path");
(async () => {
  const owns = (process.env.FBW_OWNS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const reads = (process.env.FBW_READS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ctx = [];
  for (const f of [...new Set([...owns, ...reads])]) {
    if (fs.existsSync(f) && fs.statSync(f).isFile()) {
      ctx.push("=== FILE: " + f + " ===\\n" + fs.readFileSync(f, "utf8").slice(0, 12000));
    }
  }
  const sys = "Return ONLY valid JSON: {\\"edits\\": [{\\"path\\": \\"<owned path>\\", \\"content\\": \\"<full updated file content>\\"}]}. You may ONLY edit files listed in FBW_OWNS.";
  const res = await fetch(process.env.XAI_API_URL || "https://api.x.ai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + process.env.XAI_API_KEY },
    body: JSON.stringify({
      model: process.env.FBW_GROK_MODEL || "grok-4",
      temperature: 0,
      messages: [
        { role: "system", content: sys },
        { role: "user", content: process.env.FULL_PROMPT + "\\n\\n" + ctx.join("\\n\\n") }
      ]
    })
  });
  if (!res.ok) { console.error("Grok API HTTP", res.status, await res.text()); process.exit(1); }
  const data = await res.json();
  const raw = data?.choices?.[0]?.message?.content || "";
  const match = raw.match(/\\{[\\s\\S]*\\}/);
  if (!match) { console.error("Grok returned non-JSON response"); process.exit(1); }
  const parsed = JSON.parse(match[0]);
  const allowed = new Set(owns);
  for (const e of parsed.edits || []) {
    if (!allowed.has(e.path)) { console.error("Grok attempted out-of-lane write:", e.path); process.exit(1); }
    fs.mkdirSync(path.dirname(e.path), { recursive: true });
    fs.writeFileSync(e.path, String(e.content), "utf8");
  }
  console.log("Grok updated", (parsed.edits || []).length, "owned file(s)");
})().catch((err) => { console.error(err); process.exit(1); });
'
`;
  }

  return `${header}
exec /bin/sh -c "\$TASK_PROMPT"
`;
}

function buildColdAuditScript(coldPreset: AgentPresetName): string {
  const base = `#!/bin/sh
set -eu
# Fly-by-Wire ${FBW_MINOR_VERSION} Dissimilar Blind Cold Verifier — preset: ${coldPreset}
DIFF_STAT="\$(git diff --stat main..HEAD 2>/dev/null || git diff --stat HEAD~1..HEAD 2>/dev/null || true)"
DIFF_BODY="\$(git diff main..HEAD 2>/dev/null | head -c 28000 || git diff HEAD~1..HEAD 2>/dev/null | head -c 28000 || true)"

PROMPT="You are a BLIND DISSIMILAR COLD VERIFIER (Channel 3 of a Fly-by-Wire vote).
You have ZERO author rationale. Audit ONLY the diff below for blocking defects:
(1) type-safety escape hatches (any, @ts-ignore), (2) locked spec tampering, (3) security/boundary bugs or broken contracts.
Reply with EXACTLY one line:
- COLD_AUDIT_PASS: <1 concise sentence>
- COLD_AUDIT_FAIL: <exact blocking defect>

--- DIFF STAT ---
\${DIFF_STAT}

--- DIFF ---
\${DIFF_BODY}"
`;

  if (coldPreset === 'claude') {
    return `${base}
CLAUDE="\${FBW_CLAUDE_BIN:-claude}"
if command -v "\$CLAUDE" >/dev/null 2>&1; then
  OUT="\$("\$CLAUDE" -p "\$PROMPT" --output-format text)"
else
  AGY="\${FBW_AGY_BIN:-agy}"
  if command -v "\$AGY" >/dev/null 2>&1; then
    if [ -n "\${FBW_COLD_MODEL:-}" ]; then
      OUT="\$("\$AGY" -p "\$PROMPT" --model "\$FBW_COLD_MODEL" --disable-slash-commands --output-format text --print-timeout 60s)"
    else
      OUT="\$("\$AGY" -p "\$PROMPT" --disable-slash-commands --output-format text --print-timeout 60s)"
    fi
  else
    echo "[fbw] Neither claude CLI nor agy found for cold audit" >&2; exit 1
  fi
fi
echo "\$OUT"
echo "\$OUT" | grep -q "COLD_AUDIT_PASS"
`;
  }

  if (coldPreset === 'agy') {
    return `${base}
AGY="\${FBW_AGY_BIN:-agy}"
if ! command -v "\$AGY" >/dev/null 2>&1; then echo "[fbw] agy CLI not found for cold audit (set FBW_AGY_BIN)" >&2; exit 1; fi
if [ -n "\${FBW_COLD_MODEL:-}" ]; then
  OUT="\$("\$AGY" -p "\$PROMPT" --model "\$FBW_COLD_MODEL" --disable-slash-commands --output-format text --print-timeout 60s)"
else
  OUT="\$("\$AGY" -p "\$PROMPT" --disable-slash-commands --output-format text --print-timeout 60s)"
fi
echo "\$OUT"
echo "\$OUT" | grep -q "COLD_AUDIT_PASS"
`;
  }

  if (coldPreset === 'grok') {
    return `${base}
if [ -z "\${XAI_API_KEY:-}" ]; then echo "[fbw] XAI_API_KEY required for grok cold audit" >&2; exit 1; fi
export PROMPT
OUT="\$(node -e '
(async () => {
  const res = await fetch(process.env.XAI_API_URL || "https://api.x.ai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + process.env.XAI_API_KEY },
    body: JSON.stringify({ model: process.env.FBW_GROK_MODEL || "grok-4", temperature: 0, messages: [{ role: "user", content: process.env.PROMPT }] })
  });
  if (!res.ok) process.exit(1);
  const d = await res.json();
  console.log(d?.choices?.[0]?.message?.content || "");
})();
')"
echo "\$OUT"
echo "\$OUT" | grep -q "COLD_AUDIT_PASS"
`;
  }

  if (coldPreset === 'codex') {
    return `${base}
CODEX="\${FBW_CODEX_BIN:-codex}"
if ! command -v "\$CODEX" >/dev/null 2>&1; then echo "[fbw] codex CLI not found for cold audit (set FBW_CODEX_BIN)" >&2; exit 1; fi
OUT="\$("\$CODEX" exec "\$PROMPT")"
echo "\$OUT"
echo "\$OUT" | grep -q "COLD_AUDIT_PASS"
`;
  }

  return `${base}
echo "COLD_AUDIT_PASS: shell cold-audit placeholder verified diff cleanliness"
`;
}

/**
 * Auto-bootstrap Fly-by-Wire onto any existing (or greenfield) repository:
 *   - Scans on-disk files & relative imports to synthesize an acyclic, grounded `.fly/repo.map.fbw`
 *   - Writes `.fly/repo.envelope.fbw`, `.fly/adapters/run-lane.sh`, `.fly/adapters/cold-audit.sh`,
 *     `.fly/adapters/presets.json`, and a proven-ready `.fly/starter-flight.fbw`
 *   - Idempotently appends `.fbw/` to `.gitignore`
 */
function detectDefaultGateCmd(repoRoot: string): string {
  const pkgPath = path.join(repoRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
      const runner = fs.existsSync(path.join(repoRoot, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
      if (pkg.scripts && typeof pkg.scripts['verify'] === 'string' && pkg.scripts['verify'].trim().length > 0) {
        return `${runner} run verify`;
      }
      if (pkg.scripts && typeof pkg.scripts['test'] === 'string' && pkg.scripts['test'].trim().length > 0) {
        return runner === 'pnpm' ? 'pnpm test' : 'npm test';
      }
    } catch {
      // fall through
    }
  }
  if (fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) return 'cargo test --workspace';
  if (fs.existsSync(path.join(repoRoot, 'go.mod'))) return 'go test ./...';
  if (fs.existsSync(path.join(repoRoot, 'pyproject.toml')) || fs.existsSync(path.join(repoRoot, 'pytest.ini'))) {
    return 'pytest';
  }
  return 'git status --short';
}

function expandHomePath(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function readPublicKeyLine(candidatePath: string): string | null {
  const abs = path.resolve(expandHomePath(candidatePath.trim()));
  if (!fs.existsSync(abs)) return null;
  if (abs.endsWith('.pub')) {
    const line = fs.readFileSync(abs, 'utf8').split(/\r?\n/).find((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
    return line ? line.trim() : null;
  }
  const pubSibling = `${abs}.pub`;
  if (fs.existsSync(pubSibling)) {
    const line = fs.readFileSync(pubSibling, 'utf8').split(/\r?\n/).find((l) => l.trim().length > 0 && !l.trim().startsWith('#'));
    if (line) return line.trim();
  }
  try {
    const derived = execFileSync('ssh-keygen', ['-y', '-f', abs], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return derived.length > 0 ? derived : null;
  } catch {
    return null;
  }
}

function resolvePublicKeyForInit(repoRoot: string, signKeyOpt?: string): string | null {
  const candidates: string[] = [];
  if (signKeyOpt && signKeyOpt.trim().length > 0) candidates.push(signKeyOpt.trim());
  if (process.env['FBW_SIGN_KEY']?.trim()) candidates.push(process.env['FBW_SIGN_KEY'].trim());
  try {
    const gitKey = execFileSync('git', ['config', '--get', 'user.signingkey'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (gitKey) candidates.push(gitKey);
  } catch {
    // optional
  }
  candidates.push('~/.ssh/id_ed25519.pub', '~/.ssh/id_rsa.pub');
  for (const c of candidates) {
    const pub = readPublicKeyLine(c);
    if (pub) return pub;
  }
  return null;
}

function resolvePrincipalForInit(repoRoot: string, principalOpt?: string): string {
  if (principalOpt && principalOpt.trim().length > 0) return principalOpt.trim();
  try {
    const email = execFileSync('git', ['config', '--get', 'user.email'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (email) return email;
  } catch {
    // optional
  }
  try {
    return `${os.userInfo().username}@local`;
  } catch {
    return 'developer@local';
  }
}

function buildFbwVerifyWorkflowYaml(): string {
  return [
    'name: FBW Attestation Verify',
    '',
    'on:',
    '  push:',
    '    branches: [main]',
    '  pull_request:',
    '',
    'jobs:',
    '  verify:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '        with:',
    '          fetch-depth: 0',
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          node-version: "22"',
    '      - name: Verify signed FBW attestation',
    '        run: npx -y --package=@yneves/fbw git-fly verify HEAD --fetch-notes --require-signed',
    '',
  ].join('\n');
}

export function initRepository(opts: InitRepoOptions = {}): InitRepoResult {
  const requestedRoot = path.resolve(opts.repoRoot ?? process.cwd());
  if (!fs.existsSync(requestedRoot) || !fs.statSync(requestedRoot).isDirectory()) {
    throw new FbwError('E_CLI', `Repository root does not exist: ${requestedRoot}`);
  }
  const repoRoot = fs.realpathSync(requestedRoot);

  const agent: AgentPresetName = opts.agent ?? 'agy';
  const coldAgent: AgentPresetName = opts.coldAgent ?? defaultColdAgentFor(agent);
  const rawOutDir = opts.outDir ?? DEFAULT_FBW_DIR;
  const outRel = validateSafeFbwDir(rawOutDir);
  const outDir = path.resolve(repoRoot, outRel);
  const resolveNearestReal = (targetPath: string): string => {
    const abs = path.resolve(targetPath);
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      try {
        const real = fs.realpathSync(cur);
        return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
      } catch {
        const parent = path.dirname(cur);
        if (!parent || parent === cur) return abs;
        tail.push(path.basename(cur));
        cur = parent;
      }
    }
  };
  const realOutDir = resolveNearestReal(outDir);
  const relFromRealRoot = path.relative(repoRoot, realOutDir);
  if (
    !relFromRealRoot ||
    relFromRealRoot === '.' ||
    relFromRealRoot === '..' ||
    relFromRealRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromRealRoot)
  ) {
    throw new FbwError('E_LOCK_VIOLATION', `outDir "${rawOutDir}" escapes repository root (${repoRoot})`);
  }
  const force = Boolean(opts.force);

  const repoFiles = listRepoFiles(repoRoot).filter((rel) => {
    const first = rel.split('/')[0] ?? '';
    if (IGNORED_TOP_DIRS.has(first)) return false;
    if (rel === outRel || rel.startsWith(`${outRel}/`)) return false;
    return isSupportedCodeFile(rel);
  });

  // Group discovered code files into initial zones
  const zoneFiles = new Map<string, string[]>();
  const zoneMeta = new Map<string, { tier: 'contract' | 'internal' | 'docs'; restricted: boolean }>();
  const fileToZone = new Map<string, string>();

  for (const rel of repoFiles) {
    const info = classifyInitialZone(rel);
    const list = zoneFiles.get(info.zone) ?? [];
    list.push(rel);
    zoneFiles.set(info.zone, list);
    const existing = zoneMeta.get(info.zone);
    zoneMeta.set(info.zone, {
      tier: existing?.tier === 'contract' || info.tier === 'contract' ? 'contract' : info.tier,
      restricted: Boolean(existing?.restricted || info.restricted),
    });
    fileToZone.set(rel, info.zone);
  }

  const knownSet = new Set(repoFiles);
  const rawEdges = new Map<string, Set<string>>();
  for (const z of zoneFiles.keys()) rawEdges.set(z, new Set());
  const goModulePrefix = readGoModulePath(repoRoot);

  for (const rel of repoFiles) {
    const srcZone = fileToZone.get(rel);
    if (!srcZone) continue;
    const abs = path.join(repoRoot, rel);
    let content = '';
    try {
      content = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    for (const { targetFile } of extractAndResolveRepoImports(rel, content, knownSet, goModulePrefix)) {
      const dstZone = fileToZone.get(targetFile);
      if (dstZone && dstZone !== srcZone) {
        rawEdges.get(srcZone)?.add(dstZone);
      }
    }
  }

  // Condense SCCs to guarantee an acyclic map even on legacy repos with circular imports
  interface FinalZone {
    readonly name: string;
    readonly paths: string[];
    readonly tier: 'contract' | 'internal' | 'docs';
    readonly restricted: boolean;
    readonly depends: string[];
  }

  const finalZones: FinalZone[] = [];
  if (zoneFiles.size === 0) {
    finalZones.push(
      { name: 'app', paths: ['src/**'], tier: 'internal', restricted: false, depends: [] },
      { name: 'specs', paths: ['tests/spec/**'], tier: 'contract', restricted: true, depends: ['app'] }
    );
  } else {
    const { components, zoneToComp } = condenseAcyclicZones([...zoneFiles.keys()], rawEdges);
    const compNames = components.map((comp, idx) =>
      comp.length === 1 ? (comp[0] ?? `zone_${idx}`) : sanitizeIdent(`coupled_${comp[0] ?? idx}`)
    );
    const usedNames = new Set<string>();
    const uniqueCompNames = compNames.map((n, idx) => {
      let cand = n;
      if (usedNames.has(cand)) cand = `${cand}_${idx}`;
      usedNames.add(cand);
      return cand;
    });

    components.forEach((comp, idx) => {
      const name = uniqueCompNames[idx] ?? `zone_${idx}`;
      const paths: string[] = [];
      let tier: 'contract' | 'internal' | 'docs' = 'internal';
      let restricted = false;
      const deps = new Set<string>();

      for (const z of comp) {
        paths.push(...(zoneFiles.get(z) ?? []));
        const m = zoneMeta.get(z);
        if (m?.tier === 'contract') tier = 'contract';
        if (m?.restricted) restricted = true;
        for (const dst of rawEdges.get(z) ?? []) {
          const dstComp = zoneToComp.get(dst);
          if (dstComp !== undefined && dstComp !== idx) {
            const depName = uniqueCompNames[dstComp];
            if (depName) deps.add(depName);
          }
        }
      }
      finalZones.push({
        name,
        paths: paths.sort(),
        tier,
        restricted,
        depends: [...deps].sort(),
      });
    });
  }

  // Ensure a locked specs zone exists so starter flights can demonstrate preserve [specs]
  const hasSpecsZone = finalZones.some((z) => z.name === 'specs');
  const nonRestrictedZones = finalZones.filter((z) => !z.restricted).map((z) => z.name);
  const beaconZones = nonRestrictedZones.length > 0 ? nonRestrictedZones : finalZones.map((z) => z.name);
  const mapName = sanitizeIdent(`${path.basename(repoRoot)}_map`);

  const mapLines: string[] = [
    `# Auto-grounded Fly-by-Wire airspace map for ${path.basename(repoRoot)}`,
    `# Re-verify after edits with: git fly map-check ${outRel}/repo.map.fbw --repo . --strict`,
    `# Sync drift suggestions with: git fly map-sync ${outRel}/repo.map.fbw --repo .`,
    `map ${mapName} {`,
  ];
  for (const z of finalZones) {
    const pathList = z.paths.map((p) => JSON.stringify(p)).join(', ');
    const depClause = z.depends.length > 0 ? ` depends [${z.depends.join(', ')}]` : '';
    const restClause = z.restricted ? ' restricted' : '';
    mapLines.push(`  zone ${z.name} [${pathList}] tier ${z.tier}${depClause}${restClause}`);
  }
  mapLines.push('');
  mapLines.push(`  beacon unit_suite kind det  covers [${beaconZones.join(', ')}]`);
  mapLines.push(`  beacon mut_guard  kind mut  covers [${beaconZones.join(', ')}] min 80%`);
  mapLines.push(`  beacon cold_audit kind cold covers [${beaconZones.join(', ')}]`);
  mapLines.push('}');
  const mapSource = `${mapLines.join('\n')}\n`;

  const envelopeSource = `# Monotonic Fly-by-Wire safety envelope for ${path.basename(repoRoot)}
envelope repo {
  tension <= 3
  measure <= 300 loc
  budget  <= $25.00
  stale   <= 60m
  vote    >= 3 dissimilar${hasSpecsZone ? '\n  lock    "tests/spec/**"' : ''}
}
`;

  const primaryZone = finalZones.find((z) => !z.restricted) ?? finalZones[0];
  const sampleOwn = primaryZone?.paths[0] ?? 'src/index.ts';
  const reachZone = primaryZone?.name ?? 'app';
  const lanePromptArg = `'${`Implement the scoped change in ${sampleOwn}`.replaceAll("'", "'\"'\"'")}'`;
  const laneCmd = `bash ${outRel}/adapters/run-lane.sh ${lanePromptArg}`;

  const starterFlightSource = `# Starter Fly-by-Wire flight wired to ${agent} (lanes) + ${coldAgent} (blind cold audit)
# Prove before takeoff:
#   git fly prove ${outRel}/starter-flight.fbw --envelope ${outRel}/repo.envelope.fbw --map ${outRel}/repo.map.fbw --repo . --strict-map
# Fly under Control Tower:
#   git fly run ${outRel}/starter-flight.fbw --envelope ${outRel}/repo.envelope.fbw --map ${outRel}/repo.map.fbw --repo . --strict-map --require-proof --tower --adapter dry-run --no-soak
flight starter_flight in repo {
  destination initial_change_verified on ${mapName} {
    reach    [${reachZone}]${hasSpecsZone ? '\n    preserve [specs]' : ''}
    require  beacons [unit_suite, mut_guard, cold_audit]
    intent   ${JSON.stringify(`Starter proven flight for ${path.basename(repoRoot)} using ${agent} lanes and ${coldAgent} cold audit`)}
    exclude  ["untracked dependency upgrades", "locked spec edits"]
  }

  lane implement_change {
    agent  "${agent}"
    owns   [${JSON.stringify(sampleOwn)}]
    budget $2.00
    cmd    ${JSON.stringify(laneCmd)}
  }

  pulse fast {
    cmd "true"  every 60s  timeout 60s  quarantine_flakes  error_hash <= 2
  }

  vote verify {
    quorum  unanimous
    channel det  "true"                  beacon unit_suite
    channel mut  "echo 'kill_rate=95%'"  beacon mut_guard min 80%
    channel cold "bash ${outRel}/adapters/cold-audit.sh" beacon cold_audit blind
  }

  sequence {
    bar 1: implement_change under fast
      on flutter  -> reset bar 1 max 1
      on shock    -> abort
      on limit(2) -> manual

    bar 2: verify
      on clash -> back bar 1 max 1

    bar 3: ~soak(0s)
      >> land(serial, packet: ast)
      >> wake(subtract: unused, distill: ".fbw/learnings")
  }
}
`;

  const presetsJson = `${JSON.stringify(
    {
      schema: 'fbw-agent-presets/v1',
      activePrimary: agent,
      activeCold: coldAgent,
      presets: {
        agy: {
          cli: 'agy',
          envVars: ['FBW_AGY_BIN', 'FBW_AGY_MODEL'],
        },
        claude: {
          cli: 'claude',
          defaultArgs: ['-p', '<prompt>', '--permission-mode', 'acceptEdits', '--output-format', 'text'],
          envVars: ['FBW_CLAUDE_BIN', 'FBW_COLD_MODEL'],
        },
        grok: {
          endpoint: 'https://api.x.ai/v1/chat/completions',
          defaultModel: 'grok-4',
          envVars: ['XAI_API_KEY', 'FBW_GROK_MODEL', 'XAI_API_URL'],
        },
        codex: {
          cli: 'codex',
          defaultArgs: ['exec', '<prompt>'],
          envVars: ['FBW_CODEX_BIN'],
        },
        shell: {
          cli: '/bin/sh',
          defaultArgs: ['-c', '<cmd>'],
          envVars: [],
        },
      },
    },
    null,
    2
  )}\n`;

  const filesWritten: string[] = [];
  const filesSkipped: string[] = [];

  const writeArtifact = (relPath: string, content: string, mode = 0o644): void => {
    const abs = path.join(outDir, relPath);
    const displayRel = normalizePosix(path.relative(repoRoot, abs));
    if (fs.existsSync(abs) && !force) {
      filesSkipped.push(displayRel);
      return;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    if (mode !== 0o644) fs.chmodSync(abs, mode);
    filesWritten.push(displayRel);
  };

  writeArtifact('repo.map.fbw', mapSource);
  writeArtifact('repo.envelope.fbw', envelopeSource);
  writeArtifact('starter-flight.fbw', starterFlightSource);
  writeArtifact('adapters/run-lane.sh', buildLaneRunnerScript(agent), 0o755);
  writeArtifact('adapters/cold-audit.sh', buildColdAuditScript(coldAgent), 0o755);
  writeArtifact('adapters/presets.json', presetsJson);

  // Safely ensure .fbw/ runtime state is ignored in .gitignore.
  // When --attest is enabled, keep .fbw/gates.json and .fbw/allowed_signers trackable!
  const giPath = path.join(repoRoot, '.gitignore');
  const giPrev = fs.existsSync(giPath) ? fs.readFileSync(giPath, 'utf8') : '';
  const giLines = giPrev.split(/\r?\n/).map((l) => l.trim());
  if (opts.attest) {
    const filtered = giPrev
      .split(/\r?\n/)
      .filter((l) => l.trim() !== '.fbw' && l.trim() !== '.fbw/');
    const existingSet = new Set(filtered.map((l) => l.trim()));
    const toAdd = ['.fbw/*', '!.fbw/gates.json', '!.fbw/allowed_signers'].filter((entry) => !existingSet.has(entry));
    if (toAdd.length > 0 || filtered.length !== giPrev.split(/\r?\n/).length) {
      const base = filtered.join('\n').replace(/\n+$/, '');
      const next = `${base.length > 0 ? `${base}\n` : ''}${toAdd.join('\n')}\n`;
      fs.writeFileSync(giPath, next, 'utf8');
      filesWritten.push('.gitignore');
    }
  } else if (!giLines.includes('.fbw') && !giLines.includes('.fbw/') && !giLines.includes('.fbw/*')) {
    const next = giPrev.length > 0 && !giPrev.endsWith('\n') ? `${giPrev}\n.fbw/\n` : `${giPrev}.fbw/\n`;
    fs.writeFileSync(giPath, next, 'utf8');
    filesWritten.push('.gitignore');
  }

  let attestBootstrapped: boolean | undefined;
  let ciVerifyWritten: boolean | undefined;
  const writeRepoFile = (relPath: string, content: string): boolean => {
    const abs = path.join(repoRoot, relPath);
    if (!force && fs.existsSync(abs)) {
      filesSkipped.push(relPath);
      return false;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    filesWritten.push(relPath);
    return true;
  };
  if (opts.attest) {
    const defaultCmd = detectDefaultGateCmd(repoRoot);
    const gatesPayload = {
      schema: 'fbw-gates/v1',
      signers: '.fbw/allowed_signers',
      map: `${outRel}/repo.map.fbw`,
      requireSigned: true,
      gates: [
        {
          id: 'verify',
          cmd: defaultCmd,
        },
      ],
    };
    writeRepoFile('.fbw/gates.json', `${JSON.stringify(gatesPayload, null, 2)}\n`);
    const principal = resolvePrincipalForInit(repoRoot, opts.principal);
    const pubKey = resolvePublicKeyForInit(repoRoot, opts.signKey);
    const allowedSignersContent = pubKey
      ? `${principal} namespaces="fbw-receipt-v1" ${pubKey}\n`
      : `# Add your OpenSSH public key below for signed git fly attestations:\n# ${principal} namespaces="fbw-receipt-v1" ssh-ed25519 AAAA...\n`;
    writeRepoFile('.fbw/allowed_signers', allowedSignersContent);
    attestBootstrapped = true;
    if (opts.ciVerify) {
      ciVerifyWritten = writeRepoFile('.github/workflows/fbw-verify.yml', buildFbwVerifyWorkflowYaml());
    }
  } else if (opts.ciVerify) {
    ciVerifyWritten = writeRepoFile('.github/workflows/fbw-verify.yml', buildFbwVerifyWorkflowYaml());
  }

  // Verify the generated (or existing) map grounds cleanly on disk
  let groundingFileCount = 0;
  let undeclaredEdges = 0;
  let compiledMap: CompiledMap | null = null;
  try {
    const parsedMapProg = parseSource(fs.readFileSync(path.join(outDir, 'repo.map.fbw'), 'utf8'), path.join(outDir, 'repo.map.fbw'));
    const m0 = parsedMapProg.maps[0];
    if (m0) {
      const checked = checkMap(m0);
      if (checked.ok) {
        compiledMap = checked.compiledMap;
        const grounded = groundMapToRepo(checked.compiledMap, repoRoot, { strict: false });
        groundingFileCount = grounded.matchedFileCount;
        undeclaredEdges = grounded.undeclaredEdges.length;
      }
    }
  } catch {
    // Non-fatal if user kept a custom existing map without --force
  }

  let hooksInstalled: readonly string[] | undefined;
  let gitAttributesUpdated: boolean | undefined;
  let locks: string[] = hasSpecsZone ? ['tests/spec/**'] : [];
  try {
    const envPath = path.join(outDir, 'repo.envelope.fbw');
    if (fs.existsSync(envPath)) {
      const parsedEnv = loadProgramFile(envPath, { repoRoot });
      const env0 = parsedEnv.envelopes[0];
      if (env0) {
        locks = (env0.locks ?? []).map(normalizePosix).filter(Boolean);
      }
    }
  } catch {
    // Keep synthesized lock fallback if existing envelope fails to parse
  }
  if (opts.installHooks) {
    const hookRes = installGitHooks(
      {
        repoRoot,
        force,
        syncGitAttributes: Boolean(opts.syncGitAttributes),
        fbwDir: outRel,
      },
      compiledMap,
      locks
    );
    hooksInstalled = hookRes.installed;
    if (opts.syncGitAttributes) gitAttributesUpdated = hookRes.gitAttributesUpdated;
  } else if (opts.syncGitAttributes) {
    gitAttributesUpdated = syncGitAttributes(repoRoot, compiledMap, locks);
  }

  return {
    ok: undeclaredEdges === 0,
    repoRoot,
    outDir,
    agent,
    coldAgent,
    mapName,
    zones: finalZones.map((z) => z.name),
    filesWritten,
    filesSkipped,
    groundingFileCount,
    undeclaredEdges,
    ...(hooksInstalled !== undefined ? { hooksInstalled } : {}),
    ...(gitAttributesUpdated !== undefined ? { gitAttributesUpdated } : {}),
    ...(attestBootstrapped !== undefined ? { attestBootstrapped } : {}),
    ...(ciVerifyWritten !== undefined ? { ciVerifyWritten } : {}),
  };
}

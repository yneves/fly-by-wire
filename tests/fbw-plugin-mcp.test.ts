import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_PRESETS,
  compileFlightFile,
  defaultColdAgentFor,
  FBW_MCP_TOOLS,
  handleMcpRequest,
  initRepository,
  proveFlight,
} from '../src/index.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'fbw.ts');
const HOOK_PATH = path.join(REPO_ROOT, 'plugin', 'hooks', 'lock-guard.sh');

const tempDirs: string[] = [];

function makeTempGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'fbw-test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'FBW Test'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

function writeRel(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('fbw init — repo bootstrap & agent presets (v2.1)', () => {
  it('bootstraps an existing multi-folder TypeScript repo into a strictly grounded map & PROVEN starter flight', () => {
    const repo = makeTempGitRepo('fbw-init-clean-');
    writeRel(repo, 'src/types.ts', 'export interface Item { id: string }\n');
    writeRel(repo, 'src/core/calc.ts', "import type { Item } from '../types.ts';\nexport const idOf = (x: Item) => x.id;\n");
    writeRel(repo, 'src/api/handler.ts', "import { idOf } from '../core/calc.ts';\nexport const handle = () => idOf({ id: '1' });\n");
    writeRel(repo, 'tests/spec/contract.test.ts', "import { handle } from '../../src/api/handler.ts';\nexport const ok = handle() === '1';\n");

    const res = initRepository({ repoRoot: repo, agent: 'agy' });
    expect(res.ok).toBe(true);
    expect(res.agent).toBe('agy');
    expect(res.coldAgent).toBe('claude');
    expect(res.groundingFileCount).toBe(4);
    expect(res.undeclaredEdges).toBe(0);
    expect(res.zones).toContain('specs');
    expect(res.filesWritten).toContain('fbw/repo.map.fbw');
    expect(res.filesWritten).toContain('fbw/repo.envelope.fbw');
    expect(res.filesWritten).toContain('fbw/starter-flight.fbw');
    expect(res.filesWritten).toContain('fbw/adapters/run-lane.sh');
    expect(res.filesWritten).toContain('fbw/adapters/cold-audit.sh');
    expect(res.filesWritten).toContain('.gitignore');

    // Re-running without --force preserves existing files
    const second = initRepository({ repoRoot: repo, agent: 'claude' });
    expect(second.filesWritten).toHaveLength(0);
    expect(second.filesSkipped.length).toBeGreaterThanOrEqual(6);

    // Re-running with --force updates presets
    const forced = initRepository({ repoRoot: repo, agent: 'grok', coldAgent: 'claude', force: true });
    expect(forced.agent).toBe('grok');
    expect(forced.coldAgent).toBe('claude');
    expect(fs.readFileSync(path.join(repo, 'fbw/adapters/run-lane.sh'), 'utf8')).toContain('XAI_API_KEY');

    // Starter flight compiles & proves PROVEN against generated map + envelope
    const ir = compileFlightFile(path.join(repo, 'fbw/starter-flight.fbw'), {
      repoRoot: repo,
      envelopePath: path.join(repo, 'fbw/repo.envelope.fbw'),
      mapPath: path.join(repo, 'fbw/repo.map.fbw'),
      prove: true,
      strictMap: true,
    });
    const proof = proveFlight(ir, ir.map ?? null, { repoRoot: repo, strictMap: true });
    expect(proof.status).toBe('PROVEN');
  });

  it('condenses circular imports in legacy repos via Tarjan SCC into an acyclic grounded map', () => {
    const repo = makeTempGitRepo('fbw-init-cyclic-');
    writeRel(repo, 'src/alpha/a.ts', "import { b } from '../beta/b.ts';\nexport const a = () => b;\n");
    writeRel(repo, 'src/beta/b.ts', "import { a } from '../alpha/a.ts';\nexport const b = () => a;\n");
    writeRel(repo, 'map/entry.ts', "import { a } from '../src/alpha/a.ts';\nexport const run = () => a;\n");

    const res = initRepository({ repoRoot: repo, agent: 'claude' });
    expect(res.ok).toBe(true);
    expect(res.undeclaredEdges).toBe(0);
    // Coupled SCC merged into a single acyclic zone, and reserved folder name "map" escaped to "z_map"
    expect(res.zones.some((z) => z.startsWith('coupled_'))).toBe(true);
    expect(res.zones).toContain('z_map');

    // Verify CLI map-check --strict passes cleanly on the synthesized map
    const cliOut = execFileSync(
      process.execPath,
      [BIN_PATH, 'map-check', path.join(repo, 'fbw/repo.map.fbw'), '--repo', repo, '--strict', '--json'],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(cliOut) as { ok: boolean; grounding: { undeclaredEdges: unknown[] } };
    expect(parsed.ok).toBe(true);
    expect(parsed.grounding.undeclaredEdges).toHaveLength(0);
  });

  it('supports every agent preset with dissimilar cold-audit defaults and CLI fbw init --json', () => {
    for (const preset of AGENT_PRESETS) {
      const cold = defaultColdAgentFor(preset);
      if (preset !== 'shell') {
        expect(cold).not.toBe(preset);
      }
      const repo = makeTempGitRepo(`fbw-preset-${preset}-`);
      writeRel(repo, 'src/index.ts', 'export const hello = 1;\n');
      const out = execFileSync(
        process.execPath,
        [BIN_PATH, 'init', '--repo', repo, '--agent', preset, '--json'],
        { encoding: 'utf8' }
      );
      const res = JSON.parse(out) as { ok: boolean; agent: string; coldAgent: string };
      expect(res.ok).toBe(true);
      expect(res.agent).toBe(preset);
      expect(res.coldAgent).toBe(cold);
      const mode = fs.statSync(path.join(repo, 'fbw/adapters/run-lane.sh')).mode & 0o111;
      expect(mode).not.toBe(0);
    }
  });

  it('emits real backend invocations for every non-shell coldAgent (including codex) and rejects outDir path traversal', () => {
    for (const coldPreset of ['agy', 'claude', 'grok', 'codex'] as const) {
      const repo = makeTempGitRepo(`fbw-cold-${coldPreset}-`);
      writeRel(repo, 'src/index.ts', 'export const ok = true;\n');
      initRepository({ repoRoot: repo, agent: 'shell', coldAgent: coldPreset });
      const script = fs.readFileSync(path.join(repo, 'fbw/adapters/cold-audit.sh'), 'utf8');
      expect(script, `coldAgent=${coldPreset} must not emit placeholder`).not.toContain('placeholder');
      expect(script).toContain('COLD_AUDIT_PASS');
      if (coldPreset === 'codex') expect(script).toContain('exec "$PROMPT"');
    }

    const repo = makeTempGitRepo('fbw-traversal-');
    writeRel(repo, 'src/index.ts', 'export const ok = true;\n');
    const escapedDir = path.resolve(repo, '../fbw-escaped-probe');
    expect(() => initRepository({ repoRoot: repo, outDir: '../fbw-escaped-probe' })).toThrow(/escapes|relative/i);
    expect(() => initRepository({ repoRoot: repo, outDir: '/tmp/fbw-abs-escape' })).toThrow(/escapes|relative/i);
    expect(fs.existsSync(escapedDir)).toBe(false);
  });
});

describe('fbw mcp — zero-dependency JSON-RPC 2.0 MCP server (v2.1)', () => {
  it('handles initialize, ping, tools/list, and live tools/call invocations directly', async () => {
    const initResp = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    expect(initResp?.id).toBe(1);
    expect((initResp?.result as { serverInfo: { name: string } }).serverInfo.name).toBe('fly-by-wire-mcp');

    const notifResp = await handleMcpRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notifResp).toBeNull();

    const listResp = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (listResp?.result as { tools: readonly { name: string }[] }).tools;
    expect(tools).toHaveLength(FBW_MCP_TOOLS.length);
    expect(tools.map((t) => t.name)).toContain('fbw_init');
    expect(tools.map((t) => t.name)).toContain('fbw_prove');
    expect(tools.map((t) => t.name)).toContain('fbw_airspace_prove');

    // Exercise fbw_init + fbw_map_check + fbw_map_sync + fbw_prove + fbw_tower_notam + fbw_tower_status + fbw_run + fbw_trace
    const repo = makeTempGitRepo('fbw-mcp-e2e-');
    writeRel(repo, 'src/index.ts', 'export const v = 42;\n');
    writeRel(repo, 'tests/spec/v.test.ts', "import { v } from '../../src/index.ts';\nexport const ok = v === 42;\n");
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    const rInit = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'fbw_init', arguments: { repoRoot: repo, agent: 'agy', coldAgent: 'claude' } },
    });
    const initPayload = JSON.parse((rInit?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as { ok: boolean };
    expect(initPayload.ok).toBe(true);

    const rCheck = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'fbw_map_check', arguments: { mapPath: 'fbw/repo.map.fbw', repoRoot: repo, strict: true } },
    });
    const checkPayload = JSON.parse((rCheck?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as { ok: boolean };
    expect(checkPayload.ok).toBe(true);

    const rSync = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'fbw_map_sync', arguments: { mapPath: 'fbw/repo.map.fbw', repoRoot: repo } },
    });
    const syncPayload = JSON.parse((rSync?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as { ok: boolean };
    expect(syncPayload.ok).toBe(true);

    const rProve = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'fbw_prove',
        arguments: {
          flightPath: 'fbw/starter-flight.fbw',
          envelopePath: 'fbw/repo.envelope.fbw',
          mapPath: 'fbw/repo.map.fbw',
          repoRoot: repo,
          strictMap: true,
        },
      },
    });
    const provePayload = JSON.parse((rProve?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as { status: string };
    expect(provePayload.status).toBe('PROVEN');

    const rNotam = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'fbw_tower_notam', arguments: { repoRoot: repo, kind: 'ADVISORY', zones: ['src_core'], message: 'MCP tower check' } },
    });
    const notamPayload = JSON.parse((rNotam?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as { summary: string };
    expect(notamPayload.summary).toBe('MCP tower check');

    const rStatus = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'fbw_tower_status', arguments: { repoRoot: repo } },
    });
    const statusPayload = JSON.parse((rStatus?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as {
      notams: { summary: string }[];
    };
    expect(statusPayload.notams.some((n) => n.summary === 'MCP tower check')).toBe(true);

    const rRun = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'fbw_run',
        arguments: {
          flightPath: 'fbw/starter-flight.fbw',
          envelopePath: 'fbw/repo.envelope.fbw',
          mapPath: 'fbw/repo.map.fbw',
          repoRoot: repo,
          adapter: 'dry-run',
          tower: true,
          noSoak: true,
        },
      },
    });
    const runPayload = JSON.parse((rRun?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as {
      status: string;
      logPath: string;
    };
    expect(runPayload.status).toBe('LANDED');

    const rTrace = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'fbw_trace', arguments: { logPath: runPayload.logPath } },
    });
    const traceText = (rTrace?.result as { content: { text: string }[] }).content[0]?.text ?? '';
    expect(traceText).toContain('|| LANDED');

    const rAirspace = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'fbw_airspace_prove', arguments: { airspacePath: path.join(REPO_ROOT, 'examples/airspace.fbw') } },
    });
    const airPayload = JSON.parse((rAirspace?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as { status: string };
    expect(airPayload.status).toBe('PROVEN');

    // Multi-map parity: fbw_prove and fbw_run must resolve destination.mapName (map_b), not blindly maps[0] (map_a)
    const multiRepo = makeTempGitRepo('fbw-mcp-multimap-');
    writeRel(multiRepo, 'src/a.ts', 'export const a = 1;\n');
    writeRel(multiRepo, 'src/b.ts', 'export const b = 2;\n');
    writeRel(
      multiRepo,
      'maps.fbw',
      `map map_a {
  zone za ["src/a.ts"] tier internal
  beacon det_a kind det covers [za]
  beacon cold_a kind cold covers [za]
}
map map_b {
  zone zb ["src/b.ts"] tier internal
  beacon det_b kind det covers [zb]
  beacon cold_b kind cold covers [zb]
}
`
    );
    writeRel(
      multiRepo,
      'flight.fbw',
      `envelope env {
  tension <= 2
  measure <= 200 loc
  budget <= $10.00
  vote >= 2 dissimilar
}
flight f_b in env {
  destination d_b on map_b {
    reach [zb]
    require beacons [det_b, cold_b]
    intent "Verify multi-map selection on map_b"
    exclude ["src/a.ts"]
  }
  lane edit_b {
    agent "shell"
    owns ["src/b.ts"]
    budget $1.00
    cmd "true"
  }
  vote v_b {
    quorum unanimous
    channel det "true" beacon det_b
    channel cold "true" beacon cold_b blind
  }
  sequence {
    bar 1: edit_b
    bar 2: v_b
    bar 3: ~soak(0s) >> land(serial)
  }
}
`
    );
    execFileSync('git', ['add', '.'], { cwd: multiRepo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init multimap'], { cwd: multiRepo, stdio: 'pipe' });

    const rMultiProve = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'fbw_prove', arguments: { flightPath: 'flight.fbw', mapPath: 'maps.fbw', repoRoot: multiRepo, strictMap: true } },
    });
    const mpPayload = JSON.parse((rMultiProve?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as {
      status: string;
      mapName: string;
    };
    expect(mpPayload.status).toBe('PROVEN');
    expect(mpPayload.mapName).toBe('map_b');

    const rMultiRun = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'fbw_run',
        arguments: { flightPath: 'flight.fbw', mapPath: 'maps.fbw', repoRoot: multiRepo, adapter: 'dry-run', tower: false, noSoak: true },
      },
    });
    const mrPayload = JSON.parse((rMultiRun?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as { status: string };
    expect(mrPayload.status).toBe('LANDED');
  });

  it('speaks BOTH NDJSON and Content-Length stdio framing over spawned `fbw mcp` process', async () => {
    // 1. NDJSON framing
    const ndjsonOut = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [BIN_PATH, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString('utf8');
      });
      child.stderr.on('data', (c: Buffer) => {
        stderr += c.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`fbw mcp exited ${code}: ${stderr}`));
        else resolve(stdout);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
      child.stdin.end();
    });

    const lines = ndjsonOut
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { id: number; result?: unknown });
    expect(lines).toHaveLength(2);
    expect(lines[0]?.id).toBe(1);
    expect(lines[1]?.id).toBe(2);

    // 2. Content-Length LSP-style framing
    const clOut = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [BIN_PATH, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`fbw mcp CL exited ${code}`));
        else resolve(stdout);
      });
      const body = JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/list' });
      child.stdin.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
      child.stdin.end();
    });

    expect(clOut.startsWith('Content-Length: ')).toBe(true);
    const sep = clOut.indexOf('\r\n\r\n');
    const parsedCl = JSON.parse(clOut.slice(sep + 4)) as { id: number; result: { tools: unknown[] } };
    expect(parsedCl.id).toBe(77);
    expect(parsedCl.result.tools).toHaveLength(FBW_MCP_TOOLS.length);
  });
});

describe('Antigravity & Claude plugin bundle + PreToolUse lock guard', () => {
  it('ships valid strict-schema plugin.json, mcp_config.json, hooks.json, and Claude manifests', () => {
    const allowedPluginKeys = new Set([
      'name',
      'description',
      'logo',
      'suggestedPrompts',
      'displayName',
      'version',
      'author',
      'homepage',
      'repository',
      'disabled',
    ]);
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin/plugin.json'), 'utf8')) as Record<string, unknown>;
    for (const k of Object.keys(manifest)) {
      expect(allowedPluginKeys.has(k)).toBe(true);
    }
    expect(manifest['name']).toBe('fly-by-wire');
    expect(Array.isArray(manifest['suggestedPrompts'])).toBe(true);
    expect((manifest['suggestedPrompts'] as unknown[]).length).toBeLessThanOrEqual(3);
    expect(fs.existsSync(path.join(REPO_ROOT, 'plugin', String(manifest['logo'])))).toBe(true);

    const mcpCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin/mcp_config.json'), 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(mcpCfg.mcpServers['fly-by-wire-mcp']).toBeDefined();

    const hooksCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin/hooks.json'), 'utf8')) as {
      'fbw-lock-guard': { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    expect(hooksCfg['fbw-lock-guard'].PreToolUse[0]?.hooks[0]?.command).toBe('./hooks/lock-guard.sh');

    const claudeManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin/plugin.json'), 'utf8')) as {
      name: string;
    };
    expect(claudeManifest.name).toBe('fly-by-wire');
  });

  it('denies edits to envelope-locked files and allows unlocked files via strict protojson output', () => {
    const repo = makeTempGitRepo('fbw-hook-guard-');
    writeRel(repo, 'fbw/repo.envelope.fbw', 'envelope repo {\n  lock "tests/spec/**"\n}\n');

    // Locked target -> deny
    const denyOut = execFileSync(HOOK_PATH, [], {
      input: JSON.stringify({
        cwd: repo,
        workspacePaths: [repo],
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'call_1',
          name: 'edit_file',
          args: { Path: path.join(repo, 'tests/spec/core.test.ts') },
        },
      }),
      encoding: 'utf8',
    });
    const denyJson = JSON.parse(denyOut) as { decision?: string; reason?: string };
    expect(denyJson.decision).toBe('deny');
    expect(denyJson.reason).toContain('tests/spec/**');
    expect(Object.keys(denyJson).sort()).toEqual(['decision', 'reason']);

    // Unlocked target -> {}
    const allowOut = execFileSync(HOOK_PATH, [], {
      input: JSON.stringify({
        cwd: repo,
        workspacePaths: [repo],
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'call_2',
          name: 'edit_file',
          args: { Path: path.join(repo, 'src/app.ts') },
        },
      }),
      encoding: 'utf8',
    });
    expect(JSON.parse(allowOut)).toEqual({});

    // EBNF list syntax lock ["tests/spec/**", "prisma/migrations/**"] + subdirectory cwd
    const listRepo = makeTempGitRepo('fbw-hook-list-');
    writeRel(
      listRepo,
      'fbw/repo.envelope.fbw',
      'envelope repo {\n  # comment\n  lock [\n    "tests/spec/**", // inline comment\n    "prisma/migrations/**"\n  ]\n}\n'
    );
    const subDir = path.join(listRepo, 'src', 'nested');
    fs.mkdirSync(subDir, { recursive: true });
    const listDenyOut = execFileSync(HOOK_PATH, [], {
      input: JSON.stringify({
        cwd: subDir,
        workspacePaths: [listRepo],
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'call_list_1',
          name: 'edit_file',
          args: { Path: path.join(listRepo, 'prisma/migrations/001.sql') },
        },
      }),
      encoding: 'utf8',
    });
    const listDenyJson = JSON.parse(listDenyOut) as { decision?: string; reason?: string };
    expect(listDenyJson.decision).toBe('deny');
    expect(listDenyJson.reason).toContain('prisma/migrations/**');

    // FIND-09: Multi-root workspacePaths — edit targeting secondary repoB locked file must be denied even when cwd is repoA
    const repoA = makeTempGitRepo('fbw-hook-multi-a-');
    const repoB = makeTempGitRepo('fbw-hook-multi-b-');
    writeRel(repoA, 'fbw/repo.envelope.fbw', 'envelope a {\n  lock "tests/spec/**"\n}\n');
    writeRel(repoB, 'fbw/repo.envelope.fbw', 'envelope b {\n  lock ["src/routes/[id].tsx", "tests/spec/**"]\n}\n');

    const multiRootDeny = execFileSync(HOOK_PATH, [], {
      input: JSON.stringify({
        cwd: repoA,
        workspacePaths: [repoA, repoB],
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'call_multi_1',
          name: 'edit_file',
          args: { Path: path.join(repoB, 'tests/spec/b.test.ts') },
        },
      }),
      encoding: 'utf8',
    });
    const multiRootJson = JSON.parse(multiRootDeny) as { decision?: string; reason?: string };
    expect(multiRootJson.decision).toBe('deny');
    expect(multiRootJson.reason).toContain('tests/spec/**');

    // FIND-10: Quoted path containing literal `]` in lock [...] list must not truncate subsequent lock entries
    const bracketDeny = execFileSync(HOOK_PATH, [], {
      input: JSON.stringify({
        cwd: repoB,
        workspacePaths: [repoB],
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'call_bracket_1',
          name: 'edit_file',
          args: { Path: path.join(repoB, 'src/routes/[id].tsx') },
        },
      }),
      encoding: 'utf8',
    });
    const bracketJson = JSON.parse(bracketDeny) as { decision?: string; reason?: string };
    expect(bracketJson.decision).toBe('deny');
    expect(bracketJson.reason).toContain('src/routes/[id].tsx');

    // Workspace without fbw/repo.envelope.fbw -> {} (fail-open no-op)
    const bareRepo = makeTempGitRepo('fbw-hook-bare-');
    const bareOut = execFileSync(HOOK_PATH, [], {
      input: JSON.stringify({
        cwd: bareRepo,
        workspacePaths: [bareRepo],
        hookEventName: 'PreToolUse',
        toolCall: {
          id: 'call_3',
          name: 'write_file',
          args: { Path: path.join(bareRepo, 'tests/spec/anything.test.ts') },
        },
      }),
      encoding: 'utf8',
    });
    expect(JSON.parse(bareOut)).toEqual({});
  });
});

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ControlTower,
  FBW_MCP_TOOLS,
  FBW_MINOR_VERSION,
  FBW_VERSION,
  handleMcpRequest,
} from '../src/index.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'fbw.ts');

const EXPECTED_MCP_TOOLS = [
  'fbw_init',
  'fbw_hooks_install',
  'fbw_verify_commit',
  'fbw_map_check',
  'fbw_map_sync',
  'fbw_prove',
  'fbw_airspace_prove',
  'fbw_airspace_run',
  'fbw_tower_status',
  'fbw_tower_notam',
  'fbw_tower_release',
  'fbw_run',
  'fbw_trace',
] as const;

describe('Cross-artifact cohesion gate (v2.2 SSOT, git-fly CLI<->MCP parity, manifests, docs)', () => {
  it('enforces single-source-of-truth version parity across code, CLI, MCP, package, plugins, and SPEC', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      version: string;
      bin: Record<string, string>;
      exports: Record<string, string>;
    };
    const agyPlugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin/plugin.json'), 'utf8')) as {
      version: string;
      name: string;
    };
    const claudePlugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin/plugin.json'), 'utf8')) as {
      version: string;
      name: string;
    };

    expect(pkg.version).toBe(FBW_VERSION);
    expect(agyPlugin.version).toBe(FBW_VERSION);
    expect(claudePlugin.version).toBe(FBW_VERSION);
    expect(FBW_VERSION.startsWith(FBW_MINOR_VERSION.slice(1))).toBe(true);

    // CLI --version --json matches SSOT
    const cliVersionRaw = execFileSync(process.execPath, [BIN_PATH, '--version', '--json'], { encoding: 'utf8' });
    const cliVersion = JSON.parse(cliVersionRaw) as { name: string; version: string; minor: string };
    expect(cliVersion).toEqual({ name: '@yneves/fbw', version: FBW_VERSION, minor: FBW_MINOR_VERSION });

    // MCP initialize serverInfo matches SSOT
    const initResp = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const info = (initResp?.result as { serverInfo: { name: string; version: string } }).serverInfo;
    expect(info).toEqual({ name: 'fly-by-wire-mcp', version: FBW_VERSION });

    // Subpath exports & binaries resolve to real executable files on disk
    for (const key of ['.', './git-native', './init', './mcp', './runtime', './trace']) {
      const target = pkg.exports[key];
      expect(target, `Missing package.json export "${key}"`).toBeTruthy();
      expect(fs.existsSync(path.join(REPO_ROOT, String(target)))).toBe(true);
    }
    expect(pkg.bin['git-fly']).toBe('./bin/git-fly.ts');
    expect(fs.statSync(path.join(REPO_ROOT, 'bin/git-fly.ts')).mode & 0o111).not.toBe(0);

    // SPEC.md matches current minor version
    const spec = fs.readFileSync(path.join(REPO_ROOT, 'SPEC.md'), 'utf8');
    expect(spec).toContain(`Specification ${FBW_MINOR_VERSION}`);
    expect(spec).not.toContain('Specification v2.0');
    expect(spec).not.toContain('Specification v2.1');
  });

  it('enforces full 13-tool CLI<->MCP symmetry across code, SPEC, README, plugin README, and SKILL.md', () => {
    const toolNames = FBW_MCP_TOOLS.map((t) => t.name);
    expect(toolNames).toEqual([...EXPECTED_MCP_TOOLS]);

    const docsToCheck = [
      'SPEC.md',
      'README.md',
      'plugin/README.md',
      'plugin/skills/fly-by-wire/SKILL.md',
    ];
    for (const rel of docsToCheck) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      for (const tool of EXPECTED_MCP_TOOLS) {
        expect(content, `${rel} missing MCP tool "${tool}"`).toContain(tool);
      }
      expect(content, `${rel} contains legacy events.ndjson`).not.toContain('events.ndjson');
      expect(content, `${rel} contains stale 9-tool count`).not.toMatch(/exposing 9 (?:zero-dependency )?tools/);
    }
  });

  it('enforces zero local-home leaks, plain-markdown rules, executable hook, and clean source banners', () => {
    const trackedManifests = [
      'package.json',
      'plugin/plugin.json',
      'plugin/mcp_config.json',
      'plugin/hooks.json',
      'plugin/hooks/lock-guard.sh',
      '.claude-plugin/plugin.json',
      '.mcp.json',
      '.github/workflows/ci.yml',
    ];
    for (const rel of trackedManifests) {
      const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(text, `${rel} leaked local developer home path`).not.toContain('/Users/');
      expect(text, `${rel} contains dead plugin:// URI`).not.toContain('plugin://');
    }

    // Antigravity plugin rules/AGENTS.md must never start with YAML frontmatter
    const rules = fs.readFileSync(path.join(REPO_ROOT, 'plugin/rules/AGENTS.md'), 'utf8');
    expect(rules.startsWith('---\n')).toBe(false);

    // Lock-guard hook must be executable
    const hookStat = fs.statSync(path.join(REPO_ROOT, 'plugin/hooks/lock-guard.sh'));
    expect(hookStat.mode & 0o111).not.toBe(0);

    // No stale hardcoded @yneves/fbw v2.0 banners in src/
    for (const ent of fs.readdirSync(path.join(REPO_ROOT, 'src'))) {
      if (!ent.endsWith('.ts')) continue;
      const src = fs.readFileSync(path.join(REPO_ROOT, 'src', ent), 'utf8');
      expect(src, `src/${ent} has stale @yneves/fbw v2.0 banner`).not.toMatch(/@yneves\/fbw v2\.0\b/);
    }
  });

  it('executes fbw_tower_release and fbw_airspace_run via MCP with full parity', async () => {
    // 1. fbw_tower_release
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-cohere-tower-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: repo, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: repo, stdio: 'pipe' });
      fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

      const tower = new ControlTower(repo);
      const req = tower.requestClearance({
        flightId: 'flight-mcp-release',
        flightName: 'mcp_release_test',
        irHash: '0'.repeat(64),
        mapHash: null,
        zones: ['core'],
        upstreamZones: [],
        baseSha: 'HEAD',
      });
      expect(req.decision).toBe('CLEARED');

      const relResp = await handleMcpRequest({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'fbw_tower_release',
          arguments: { repoRoot: repo, targetId: 'flight-mcp-release', outcome: 'RELEASED' },
        },
      });
      const relPayload = JSON.parse((relResp?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as {
        ok: boolean;
        released: { flightId: string } | null;
      };
      expect(relPayload.ok).toBe(true);
      expect(relPayload.released?.flightId).toBe('flight-mcp-release');
      expect(tower.getStatus().clearances).toHaveLength(0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }

    // 2. fbw_airspace_run error validation on invalid adapter
    const badAirResp = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: {
        name: 'fbw_airspace_run',
        arguments: { airspacePath: path.join(REPO_ROOT, 'examples/airspace.fbw'), adapter: 'invalid-adapter' },
      },
    });
    expect((badAirResp?.result as { isError?: boolean }).isError).toBe(true);

    // 3. fbw_airspace_run happy path with relative airspacePath resolved against airspaceRoot
    const airRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fbw-cohere-airspace-'));
    try {
      const mkAirport = (name: string): void => {
        const dir = path.join(airRoot, 'repos', name);
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src/index.ts'), `export const ${name} = 1;\n`, 'utf8');
        fs.writeFileSync(
          path.join(dir, 'repo.map.fbw'),
          `map ${name}_map {\n  zone core ["src/index.ts"] tier contract\n  beacon det kind det covers [core]\n  beacon cold kind cold covers [core]\n}\n`,
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'repo.envelope.fbw'),
          `envelope repo {\n  tension <= 2\n  measure <= 200 loc\n  budget <= $10.00\n  vote >= 2 dissimilar\n}\n`,
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'flight.fbw'),
          `flight update_${name} in repo {\n  destination ok on ${name}_map {\n    reach [core]\n    require beacons [det, cold]\n    intent "Airspace dry-run leg ${name}"\n    exclude ["none"]\n  }\n  lane l {\n    agent "shell"\n    owns ["src/index.ts"]\n    budget $1.00\n    cmd "true"\n  }\n  vote v {\n    quorum unanimous\n    channel det "true" beacon det\n    channel cold "true" beacon cold blind\n  }\n  sequence {\n    bar 1: l\n    bar 2: v\n    bar 3: ~soak(0s) >> land(serial)\n  }\n}\n`,
          'utf8'
        );
        execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
        execFileSync('git', ['config', 'user.email', 'fbw@example.com'], { cwd: dir, stdio: 'pipe' });
        execFileSync('git', ['config', 'user.name', 'FBW'], { cwd: dir, stdio: 'pipe' });
        execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
      };
      mkAirport('core');
      mkAirport('app');
      fs.writeFileSync(
        path.join(airRoot, 'mission.airspace.fbw'),
        `airspace demo_air {
  airport core repo "./repos/core" map "repo.map.fbw" envelope "repo.envelope.fbw"
  airport app  repo "./repos/app"  map "repo.map.fbw" envelope "repo.envelope.fbw"
    depends [core via "pkg:@demo/core"]
}
mission ship_demo over demo_air {
  budget <= $20.00
  max_go_arounds <= 1
  slot_ttl 5m
  leg core_leg on core {
    flight "flight.fbw"
    airway expand_only
    compat_cmd "true"
    budget $5.00
  }
  leg app_leg on app {
    flight "flight.fbw"
    airway leaf
    budget $5.00
  }
  schedule auto_waves(mode: topological)
}
`,
        'utf8'
      );

      const okAirResp = await handleMcpRequest({
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: {
          name: 'fbw_airspace_run',
          arguments: {
            airspaceRoot: airRoot,
            airspacePath: 'mission.airspace.fbw',
            adapter: 'dry-run',
            strictMap: true,
            requireProof: true,
            noSoak: true,
          },
        },
      });
      expect((okAirResp?.result as { isError?: boolean }).isError).toBeUndefined();
      const okPayload = JSON.parse((okAirResp?.result as { content: { text: string }[] }).content[0]?.text ?? '{}') as {
        status: string;
        slotOrder: string[];
      };
      expect(okPayload.status).toBe('LANDED');
      expect(okPayload.slotOrder).toEqual(['core', 'app']);
    } finally {
      fs.rmSync(airRoot, { recursive: true, force: true });
    }
  });
});

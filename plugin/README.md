# Fly-by-Wire Plugin (`@yneves/fbw`)

First-class plugin bundle for **Antigravity (`agy`)**, **Claude Code**, **Cursor**, **VS Code**, **Codex**, and **Grok**.

## What This Bundle Provides

| Component | Path | Purpose |
| :--- | :--- | :--- |
| **MCP Server** | `mcp_config.json` (`fly-by-wire-mcp`) | Exposes 13 zero-dependency tools (`fbw_init`, `fbw_hooks_install`, `fbw_verify_commit`, `fbw_map_check`, `fbw_map_sync`, `fbw_prove`, `fbw_airspace_prove`, `fbw_airspace_run`, `fbw_tower_status`, `fbw_tower_notam`, `fbw_tower_release`, `fbw_run`, `fbw_trace`) over stdio JSON-RPC 2.0. |
| **Skill** | `skills/fly-by-wire/SKILL.md` | Operational workflow for bootstrapping repos, grounding maps, proving `T0`–`T9`, and running Tower-coordinated flights. |
| **Always-On Rules** | `rules/AGENTS.md` | Keeps agents aligned with `fbw/repo.map.fbw`, envelope locks, and prove-before-takeoff discipline. |
| **Lock Guard Hook** | `hooks.json` + `hooks/lock-guard.sh` | `PreToolUse` guard that automatically blocks writes to paths locked in `<workspace>/fbw/repo.envelope.fbw`. |

## Installation

### Antigravity (`agy`)
Copy `plugin/` into `~/.gemini/config/plugins/fly-by-wire/` (or point `mcp_config.json` to your local checkout's `bin/fbw.ts mcp`).

### Claude Code
From the repository root, install as a local plugin or add the MCP server directly:
```sh
claude mcp add fly-by-wire-mcp -- npx -y @yneves/fbw mcp
```
Or copy `.mcp.json` into your project root.

### Cursor / Windsurf / VS Code
Add `fly-by-wire-mcp` to `.cursor/mcp.json` or `.vscode/mcp.json`:
```json
{
  "mcpServers": {
    "fly-by-wire-mcp": {
      "command": "npx",
      "args": ["-y", "@yneves/fbw", "mcp"]
    }
  }
}
```

### Multi-Agent Execution Presets (`agy`, `claude`, `grok`, `codex`)
Inside any existing Git repository:
```sh
npx @yneves/fbw init --agent agy --cold claude
# or:
npx @yneves/fbw init --agent claude --cold agy
npx @yneves/fbw init --agent grok --cold claude   # requires XAI_API_KEY
npx @yneves/fbw init --agent codex --cold claude
```

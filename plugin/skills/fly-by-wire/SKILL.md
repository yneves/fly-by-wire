---
name: fly-by-wire
description: Bootstrap, ground, formally prove (T0-T9), coordinate via Git-native Control Tower, and execute multi-agent Fly-by-Wire (*.fbw) flights across existing repositories and multi-repo airspaces. Use when initializing Fly-by-Wire on a repo, checking architectural map drift, proving flight plans or airspace missions before takeoff, inspecting Control Tower clearances/NOTAMs, or running multi-agent flights with agy, Claude, Grok, or Codex.
---

# Fly-by-Wire (`*.fbw`) Operations

Use the bundled `fly-by-wire-mcp` tools (or `fbw` CLI) to keep agentic software engineering formally bounded, architecturally grounded, and coordinated across concurrent flights.

## Standard Workflow

### 1. Attach Fly-by-Wire to an Existing Repository
Call `fbw_init` (or `fbw init --agent agy|claude|grok|codex --cold claude|agy|grok`) on the target repo root:
- Scans on-disk JS/TS/JSX/TSX files and relative imports, automatically condensing cyclic legacy folders via Tarjan SCC so the generated `fbw/repo.map.fbw` is guaranteed acyclic and strictly grounded (`undeclared=0`).
- Writes `fbw/repo.envelope.fbw`, `fbw/starter-flight.fbw`, `fbw/adapters/run-lane.sh`, `fbw/adapters/cold-audit.sh`, `fbw/adapters/presets.json`, and appends `.fbw/` to `.gitignore`.
- Existing files are preserved unless `force: true` (`--force`).

### 2. Ground & Synchronize the Airspace Map (`T0`)
- Call `fbw_map_check` (`strict: true`) to verify real on-disk relative imports match `map.depends` (`E_MAP_DRIFT` on any undeclared cross-zone import).
- Call `fbw_map_sync` to detect newly added unmapped code files, undeclared edges, unused `depends` declarations, and empty zones with actionable patch suggestions.

### 3. Formally Prove Before Spending Agent Tokens (`T0`–`T9`)
- **Single repository:** Call `fbw_prove` on `<flight.fbw>` with `envelopePath`, `mapPath`, `repoRoot`, and `strictMap: true`. Verify `status === "PROVEN"` across `T0`–`T6` before launching agents. Pass `tlaDir` or `smtOut` to export standalone TLA+ (`.tla`/`.cfg`) and SMT-LIB2 (`QF_LIA`) proof artifacts.
- **Multi-repository airspace:** Call `fbw_airspace_prove` on `<airspace.fbw>` to prove `T7`–`T9` (backward-compatible airways, deadlock-free EDCT slots, VFR containment).

### 4. Inspect Control Tower & Execute Flights
- Call `fbw_tower_status` before mutating shared zones to view active clearances, runway locks, and recent NOTAMs in `.git/fbw-tower/`.
- Use `fbw_tower_notam` to broadcast `ADVISORY`, `VFR_TRAFFIC`, or `FREEZE` notices to active flights, and `fbw_tower_release` to release a stale or completed clearance by flight ID or clearance ID.
- Always dry-run first with `fbw_run` (single repo) or `fbw_airspace_run` (multi-airport mission) using `adapter: "dry-run"`, `requireProof: true`, and `strictMap: true`, then switch to `adapter: "shell"`, `tower: true`, `applyToRepo: true` for live execution in detached Git worktrees with automatic VFR `GO_AROUND` protection.
- Inspect any flight log with `fbw_trace` on the returned `logPath`.

## Dissimilar Agent Pairings
Fly-by-Wire enforces dissimilar blind cold audits (`vote >= 3 dissimilar`):
- Primary `agy` (Gemini) -> Cold audit `claude`
- Primary `claude` -> Cold audit `agy`
- Primary `grok` (`XAI_API_KEY`) -> Cold audit `claude`
- Primary `codex` -> Cold audit `claude`

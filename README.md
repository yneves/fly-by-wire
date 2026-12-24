# Fly-by-Wire (`*.fbw`)

**A declarative progression language, grounded repository airspace mapper, composable reuse suite, closed-loop Air Traffic Control Tower, multi-airport federation engine, exhaustive finite-state formal prover (`T0`–`T9` with TLA+ & SMT-LIB2 exporters), and isolated Git worktree Conductor runtime for agentic software engineering.**

Companion implementation to the interactive essay at [yneves.com/fly-by-wire](https://yneves.com/fly-by-wire).
Zero runtime dependencies — strict erasable TypeScript executed natively by Node.js ESM (`>= 22.18`).

---

## Why Fly-by-Wire?

Coding agents are high-gain actuators operating over a shared repository. Prompting alone cannot bound concurrency, stop retry doom-loops, prevent silent scope drift across module boundaries, or guarantee that independent checks ran *after* the last edit.

`*.fbw` separates **Score** from **Conductor** (like GitHub Actions YAML ↔ Runner):

1. **Airspace Map (`*.map.fbw`)** — Declares repository zones, blast-radius tiers, causal `depends` DAG, `restricted` no-fly zones, and verification `beacon`s, grounded against real on-disk JS/TS/TSX/JSX relative imports (`fbw map-check`).
2. **Flight Progression (`*.fbw`)** — Declares a monotonic safety `envelope`, a typed `destination` on the map (or `frame`), static `lane` or generative `lanes = over glob(...)` ownership registers, multi-rate inner-loop `pulse`, dissimilar `vote` quorum, and barline progression with bounded recovery (`reset`, `split`, `back`, `manual`, `abort`) and cadence (`~soak >> land >> wake`).
3. **Exhaustive Formal Prover (`fbw prove`)** — Model-checks the workflow's finite-state transition system across all possible agent outcomes *before* spending tokens, emitting a content-addressed **`flight-proof/v1`** certificate (plus optional **TLA+** `.tla`/`.cfg` and **SMT-LIB2** `QF_LIA` `.smt2` models for TLC / Z3).
4. **Conductor Runtime (`fbw run`)** — Re-verifies the sealed proof and live repo map before takeoff, then executes each lane inside a detached `git worktree` and sanitized `env -i` sandbox with SHA-256 lock monitoring, ownership enforcement, error-hash flutter breakers, diff-LOC area-rule guards, dissimilar multi-channel voting, serial fast-forward landing, and an append-only NDJSON Flight Data Recorder (`fbw trace`).

---

## Quickstart

```sh
git clone https://github.com/yneves/fly-by-wire.git
cd fly-by-wire
pnpm install
```

### 1. Ground the repository airspace map & run closed-loop map-sync
```sh
pnpm run map:check
# MAP OK  map=fbw_core  zones=7  beacons=3  files=33  edges=18  undeclared=0
pnpm run map:sync
# MAP SYNC CLEAN  map=fbw_core  matched=33  unmapped=0  undeclared=0  unusedDeps=1  emptyZones=0
```

### 2. Formally prove flights (`T0`–`T6`) & multi-airport airspace mission (`T7`–`T9`)
```sh
pnpm run prove:example
pnpm run prove:reuse
pnpm run prove:airspace
```

### 3. Export TLA+ and SMT-LIB2 formal models (for TLC / Z3)
```sh
pnpm fbw prove examples/proven-flight.fbw \
  --envelope examples/repo.envelope.fbw \
  --map examples/repo.map.fbw \
  --repo . --strict-map \
  --out proof.json --tla ./tla-out --smt ./flight.smt2
```

### 4. Compile a frozen proof-carrying Flight IR & dry-run the Conductor
```sh
pnpm fbw compile examples/proven-flight.fbw \
  --envelope examples/repo.envelope.fbw \
  --map examples/repo.map.fbw \
  --repo . --strict-map \
  --out flight.ir.json

pnpm fbw run flight.ir.json \
  --envelope examples/repo.envelope.fbw \
  --map examples/repo.map.fbw \
  --repo . --require-proof --strict-map \
  --adapter dry-run --no-soak
```

### 5. Run the strict typecheck and full test suite (including real git worktree & v1.2 reuse tests)
```sh
pnpm run typecheck
pnpm test
```

---

## Reusable Charts, Procedures & `auto_waves()` (v1.2)

Define reusable `envelope`, `pulse`, `vote`, `map_template`, and `procedure` libraries once and compose them across repositories via repo-contained `use` imports. All reuse desugars purely in Phase-1 into `flight-ir/v1` before `T0`–`T6`, Z3, and TLA+ TLC verification:

```fbw
use "./lib/gates.fbw" { envelope standard_repo, pulse fast, vote standard_verify }
use "./lib/charts.fbw" as charts
use "./lib/procedures.fbw" as proc

map fbw_from_template from charts.layered_compiler(...)

flight reuse_dogfood in standard_repo {
  destination compiler_reuse_verified on fbw_from_template { ... }
  # ...lanes...
  sequence from proc.contract_fanout(
    contract_lane: freeze_types,
    work_waves:    auto_waves(from: fbw_from_template, exclude: [freeze_types]),
    verify_vote:   standard_verify,
    pulse_name:    fast,
    soak_dur:      1m,
    distill_dir:   "docs/regressions/"
  )
}
```

See [`examples/reuse-flight.fbw`](./examples/reuse-flight.fbw) and [`examples/lib/`](./examples/lib/) for a runnable, strictly grounded example.

---

## Formal Airworthiness Theorems (`T0`–`T6`)

Semantic correctness of arbitrary software is undecidable; **flight airworthiness** over a finite `(map, envelope, destination, flight)` transition system is decidable and exhaustively verified by `fbw prove`:

| Theorem | Property | What It Proves |
| :--- | :--- | :--- |
| **`T0_MAP_GROUNDING`** | Zero undeclared cross-zone imports | Real on-disk relative imports match `map.depends` (`E_MAP_DRIFT`) |
| **`T1_TERMINATION`** | `AF (LANDED \| ABORTED \| MANUAL_HANDOFF)` | Acyclic state space; exact upper bounds on `maxSteps` and `maxLaneAttempts` |
| **`T2_WORST_CASE_BUDGET`** | `AG (cost <= envelope.budget)` | Exact worst-case spend across all retries (`reset`/`split`/`limit`) and `back` replays (micro-dollar precision) |
| **`T3_NO_UNVERIFIED_LANDING`** | `AG (LANDED -> required_beacons_fresh & mutated_zones_covered)` | Mutating a zone invalidates beacons covering that zone *and* all transitive `downstream` zones; `quorum majority` checks all inclusion-minimal passing subsets |
| **`T4_DESTINATION_COVERAGE`** | `AG (LANDED -> destination_reach_covered)` | Every reachable `LANDED` state covers every zone in `destination.reach` |
| **`T5_AIRSPACE_AND_DEPENDENCY_SAFETY`** | `AG (no_protected_touch & no_uncharted_owns & no_dep_race & (!LANDED -> repo_unmutated))` | Zero `restricted`/`preserve` or uncharted touches, zero concurrent races across `map.depends`, zero repo mutations on abort |
| **`T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE`** | `EF LANDED & AG (!terminal -> EX any)` | Concrete shortest witness reaches `LANDED` with zero deadlocked non-terminal states |

---

## Closed-Loop Control Tower & Multi-Airport Airspace (v2.0)

Version 2.0 scales Fly-by-Wire from a single aircraft in one repo to **Air Traffic Control across shared repos and multi-repo architectures**:

- **Control Tower (`fbw tower` & `fbw run --tower`):** Zero-dependency Git-native atomic clearance store (`.git/fbw-tower/` + `refs/fbw/tower`, shared across all worktrees) with optional loopback HTTP server (`fbw tower serve --token ...`). Grants parallel `CLEARED` leases on disjoint zones and enforces `HOLD` / `HOLD_FOR_WAKE` on overlapping or causally coupled zones.
- **Live VFR Traffic & Bounded Autonomous `GO_AROUND`:** Before fast-forward touchdown on `main`, the Tower classifies any out-of-band human/concurrent commits against `repo.map.fbw`. Strictly disjoint traffic triggers automatic rebase (`disjoint_rebase`); upstream causal traffic invalidates stale beacons, posts a `VFR_TRAFFIC` NOTAM, rebases, and **re-verifies all `vote` channels (`T3`)** before landing (`causal_reverify`)—or aborts cleanly (`T5`).
- **Closed-Loop Map Sync (`fbw map-sync`):** Continuously compares live repo files and imports against `repo.map.fbw`, reporting unmapped code files, undeclared edges, empty zones, and unused dependencies.
- **Multi-Airport Federation (`examples/airspace.fbw` & `fbw airspace`):** Connects multiple repositories via explicit versioned airways (`depends [schemas via "pkg:@acme/schemas"]`), books atomic topological EDCT slots across airport Towers (`T8`), enforces backward-compatible `expand_only` airways or compensating `alternate` rollback flights (`T7`), and verifies `T7`–`T9` formally with **TLA+ (TLC)** and **SMT-LIB2 (Z3 `unsat`)**.

| En-Route Theorem | Property | What It Proves Before Takeoff |
| :--- | :--- | :--- |
| **`T7_BACKWARD_COMPAT_AIRWAY`** | `AG (PARTIAL_ABORT -> all_landed_nonleaf_airways_expand_only_or_compensated)` | Downstream failure never strands an uncompensated breaking upstream contract |
| **`T8_DEADLOCK_FREE_SLOTS`** | `AG (slot_order_acyclic & bounded_ttl & cost <= budget) & EF LANDED` | Global topological airport slot order eliminates cross-tower deadlocks; worst-case spend (including rollbacks) stays inside budget |
| **`T9_MIXED_TRAFFIC_CONTAINMENT`** | `AG (VFR_DISTURBANCE -> (GO_AROUND_REVERIFIED \| CLEAN_ABORT))` | Unplanned VFR traffic at any airport never lands with stale beacons |

---

## Attach to Existing Repos, IDEs & AI Agents (v2.1)

### Auto-Bootstrap Any Repository (`fbw init`)
Attach Fly-by-Wire to an existing (or greenfield) Git repository with one command. `fbw init` scans real on-disk relative imports, condenses circular legacy folders via Tarjan SCC into an acyclic grounded `fbw/repo.map.fbw`, creates `fbw/repo.envelope.fbw` and `fbw/starter-flight.fbw`, wires `.gitignore`, and generates executable lane & dissimilar cold-audit runners for **`agy`**, **`claude`**, **`grok`**, **`codex`**, or **`shell`**:

```sh
fbw init --repo /path/to/repo --agent agy --cold claude
# Other presets:
fbw init --agent claude --cold agy
fbw init --agent grok --cold claude    # uses XAI_API_KEY
fbw init --agent codex --cold claude
```

### Zero-Dependency MCP Server (`fbw mcp`) & Native Plugins
`fbw mcp` starts a zero-dependency JSON-RPC 2.0 MCP stdio server (supporting both NDJSON and `Content-Length:` framing) exposing **11 tools** with full CLI operational parity: `fbw_init`, `fbw_map_check`, `fbw_map_sync`, `fbw_prove`, `fbw_airspace_prove`, `fbw_airspace_run`, `fbw_tower_status`, `fbw_tower_notam`, `fbw_tower_release`, `fbw_run`, and `fbw_trace`.

- **Antigravity (`agy`) Plugin:** [`plugin/`](./plugin/) bundles `plugin.json`, `mcp_config.json` (`fly-by-wire-mcp`), `skills/fly-by-wire/SKILL.md`, `rules/AGENTS.md`, and a `PreToolUse` lock-guard hook (`hooks.json` + `hooks/lock-guard.sh`) that automatically blocks edits to paths locked in `fbw/repo.envelope.fbw`.
- **Claude Code / Cursor / Windsurf / VS Code:** Ready-to-use [`.claude-plugin/plugin.json`](./.claude-plugin/plugin.json) and [`.mcp.json`](./.mcp.json) ship at the repo root (`claude mcp add fly-by-wire-mcp -- npx -y @yneves/fbw mcp`).

---

## CLI Reference

```sh
fbw --version [--json]
fbw init      [--repo <dir>] [--agent agy|claude|grok|codex|shell] [--cold agy|claude|grok|codex|shell] [--out-dir fbw] [--force] [--json]
fbw mcp       (starts JSON-RPC 2.0 MCP stdio server)
fbw map-check <map.fbw> [--repo <dir>] [--strict] [--json]
fbw map-sync  <map.fbw> [--repo <dir>] [--json]
fbw prove     <flight.fbw|ir.json> [--map <map.fbw>] [--envelope <env.fbw>] [--repo <dir>] [--strict-map] [--out <proof.json>] [--tla <dir>] [--smt <file.smt2>] [--json]
fbw check     <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--json]
fbw compile   <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--out <ir.json>]
fbw run       <flight.fbw|ir.json> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--adapter shell|dry-run] [--tower] [--max-go-arounds <n>] [--lease-ttl <ms>] [--log <dir>] [--no-soak] [--apply] [--enforce-stale] [--strict-map] [--require-proof] [--json]
fbw trace     <flight-log.ndjson>
fbw tower     status|notam|release|serve [arg] [--repo <dir>] [--host 127.0.0.1] [--port 4720] [--token <secret>] [--zones z1,z2] [--kind ADVISORY] [--json]
fbw airspace  check|prove|compile|run <airspace.fbw|ir.json> [--root <dir>] [--out <file>] [--tla <dir>] [--smt <file.smt2>] [--adapter shell|dry-run] [--apply] [--no-soak] [--strict-map] [--require-proof] [--log <dir>] [--json]
```

---

## Project Layout

- [`SPEC.md`](./SPEC.md) — Complete v2.1 EBNF grammar, reuse semantics, Control Tower & VFR Go-Around spec, multi-airport `airspace.fbw` grammar, `T0`–`T9` formal proofs, `fbw init` / MCP / plugin contract, and runtime semantics.
- [`bin/fbw.ts`](./bin/fbw.ts) — CLI entrypoint (native Node.js erasable TypeScript).
- [`src/`](./src/) — Canonical domain types, lexer, parser, secure `use` loader, template/`auto_waves` expander, airspace compiler, Phase-1 expander, static Preflight checker, map grounder & closed-loop `map-sync`, `T0`–`T6` and `T7`–`T9` formal provers + TLA+/SMT-LIB2 exporters, IR serializer/validator, git worktree sandbox, Control Tower + loopback HTTP server, Conductor runtime + En-Route airspace runner, NDJSON Flight Data Recorder, ASCII trace renderer, repo bootstrapper (`src/init.ts`), and zero-dep MCP stdio server (`src/mcp.ts`).
- [`plugin/`](./plugin/) & [`.claude-plugin/`](./.claude-plugin/) — Publishable Antigravity plugin bundle (MCP server, skill, always-on rules, `PreToolUse` envelope lock guard) and Claude Code / IDE plugin manifests.
- [`examples/`](./examples/) — Grounded repository envelope ([`repo.envelope.fbw`](./examples/repo.envelope.fbw)), self-grounded codebase map ([`repo.map.fbw`](./examples/repo.map.fbw)), formally proven destination flight ([`proven-flight.fbw`](./examples/proven-flight.fbw)), v1.2 reuse dogfood flight ([`reuse-flight.fbw`](./examples/reuse-flight.fbw)) + shared library ([`examples/lib/`](./examples/lib/)), v2.0 multi-airport airspace mission ([`airspace.fbw`](./examples/airspace.fbw)), static flight ([`static-flight.fbw`](./examples/static-flight.fbw)), and generative fan-out flight ([`generative-flight.fbw`](./examples/generative-flight.fbw)).
- [`tests/`](./tests/) — End-to-end unit, v1.2 reuse/security, v2.0 Control Tower / live VFR Go-Around / multi-airport Git mission, v2.1 `fbw init` / MCP stdio / plugin hook, cross-artifact cohesion gate, formal prover, exporter, CLI, anti-forgery, and real git worktree runtime tests.

## License

[MIT](./LICENSE)

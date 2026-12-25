# Fly-by-Wire (`git fly` / `*.fbw`)

**A Git-native progression language (`git fly`), polyglot repository airspace mapper (JS/TS, Python, Go, Rust), proof-carrying Git commit protocol (`FBW-*` trailers & `refs/notes/fbw`), serverless remote-CAS Air Traffic Control Tower (`refs/fbw/tower`), multi-airport federation engine, exhaustive formal provers (`T0`–`T9` with TLA+ & SMT-LIB2), Git enforcement hooks, isolated worktree Conductor, and 13-tool MCP server for agentic software engineering.**

Companion implementation to the interactive essay at [yneves.com/fly-by-wire](https://yneves.com/fly-by-wire).
Zero runtime dependencies — strict erasable TypeScript executed natively by Node.js ESM (`>= 22.18`).

---

## Why Fly-by-Wire?

Coding agents are high-gain actuators operating over a shared repository. Prompting alone cannot bound concurrency, stop retry doom-loops, prevent silent scope drift across module boundaries, or guarantee that independent checks ran *after* the last edit.

`*.fbw` separates **Score** from **Conductor** (like GitHub Actions YAML ↔ Runner):

1. **Airspace Map (`*.map.fbw`)** — Declares repository zones, blast-radius tiers, causal `depends` DAG, `restricted` no-fly zones, and verification `beacon`s, grounded against real on-disk polyglot imports (JS/TS/JSX/TSX, Python, Go, Rust) (`git fly map-check`).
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
# MAP OK  map=fbw_core  zones=7  beacons=3  files=36  edges=18  undeclared=0
pnpm run map:sync
# MAP SYNC CLEAN  map=fbw_core  matched=36  unmapped=0  undeclared=0  unusedDeps=1  emptyZones=0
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

## Git-Native Protocol (`git fly`, v2.2) & IDE/Agent Integration

### 1. 10-Second Day-1 Setup (`git fly init --hooks --gitattributes`)
Because `@yneves/fbw` ships a `git-fly` binary on `PATH`, Git natively dispatches every subcommand as **`git fly ...`**. One command bootstraps any **JS/TS, Python, Go, or Rust** repository with Tarjan SCC acyclic map condensation, executable `agy`/`claude`/`grok`/`codex`/`shell` presets, Git `pre-commit`/`pre-push` hooks, and `.gitattributes` zone/lock annotations:

```sh
git fly init --repo . --hooks --gitattributes --agent agy --cold claude
git check-attr fbw-lock tests/spec/contract.test.ts   # fbw-lock: true
git fly <flight.fbw> --tower --apply                  # shorthand for `git fly run`
```

### 2. Proof-Carrying Commits (`FBW-*` Trailers + `refs/notes/fbw` + `git fly verify`)
Every landed commit stamps RFC-822 `FBW-*` trailers (`FBW-Flight`, `FBW-Lane`, `FBW-IR-Hash`, `FBW-Proof-Hash`, `FBW-Map-Hash`, `FBW-Theorems`, `FBW-Blast-Tier`) and attaches a full `fbw-commit-proof/v1` JSON certificate onto **`refs/notes/fbw`**. Verify any commit or range offline:

```sh
git fly verify main..HEAD --require-proof
git push origin refs/notes/fbw
```

### 3. Serverless Distributed Control Tower (`--remote origin` / `refs/fbw/tower` CAS)
Coordinate concurrent agents across laptops and CI runners using **only a standard Git remote** via atomic Compare-And-Swap (`git push --force-with-lease=refs/fbw/tower:<expectedOid>`):

```sh
git fly tower status --remote origin
git fly run fbw/flight.fbw --tower-remote origin --apply
```

### 4. Zero-Dependency 13-Tool MCP Server (`git fly mcp` / `fbw mcp`) & Native Plugins
`git fly mcp` (alias `fbw mcp`) starts a zero-dependency JSON-RPC 2.0 MCP stdio server (NDJSON + `Content-Length:` framing) exposing **13 tools** with full CLI parity: `fbw_init`, `fbw_hooks_install`, `fbw_verify_commit`, `fbw_map_check`, `fbw_map_sync`, `fbw_prove`, `fbw_airspace_prove`, `fbw_airspace_run`, `fbw_tower_status`, `fbw_tower_notam`, `fbw_tower_release`, `fbw_run`, and `fbw_trace`.

- **Antigravity (`agy`) Plugin:** [`plugin/`](./plugin/) bundles `plugin.json`, `mcp_config.json` (`fly-by-wire-mcp`), `skills/fly-by-wire/SKILL.md`, `rules/AGENTS.md`, and a `PreToolUse` lock-guard hook (`hooks.json` + `hooks/lock-guard.sh`) that blocks edits to paths locked in `fbw/repo.envelope.fbw`.
- **Claude Code / Cursor / Windsurf / VS Code:** Ready-to-use [`.claude-plugin/plugin.json`](./.claude-plugin/plugin.json) and [`.mcp.json`](./.mcp.json) ship at the repo root (`claude mcp add fly-by-wire-mcp -- npx -y @yneves/fbw mcp`).

---

## CLI Reference (`git fly` / `fbw`)

```sh
git fly --version [--json]
git fly <flight.fbw|mission.airspace.fbw> [run flags...]
git fly init      [--repo <dir>] [--agent agy|claude|grok|codex|shell] [--cold agy|claude|grok|codex|shell] [--out-dir fbw] [--hooks] [--gitattributes] [--force] [--json]
git fly hooks     install|status|uninstall|pre-commit|pre-push [--repo <dir>] [--out-dir fbw] [--gitattributes] [--remote origin] [--require-proof] [--force] [--json]
git fly verify    [rev-range] [--repo <dir>] [--envelope <env.fbw>] [--map <map.fbw>] [--out-dir fbw] [--require-proof] [--allow-override] [--json]
git fly mcp       (starts zero-dependency 13-tool JSON-RPC 2.0 MCP stdio server)
git fly map-check <map.fbw> [--repo <dir>] [--strict] [--json]
git fly map-sync  <map.fbw> [--repo <dir>] [--json]
git fly prove     <flight.fbw|ir.json> [--map <map.fbw>] [--envelope <env.fbw>] [--repo <dir>] [--strict-map] [--out <proof.json>] [--tla <dir>] [--smt <file.smt2>] [--json]
git fly check     <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--json]
git fly compile   <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--out <ir.json>]
git fly run       <flight.fbw|ir.json> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--adapter shell|dry-run] [--tower] [--tower-remote origin] [--max-go-arounds <n>] [--lease-ttl <ms>] [--no-git-notes] [--log <dir>] [--no-soak] [--apply] [--enforce-stale] [--strict-map] [--require-proof] [--json]
git fly trace     <flight-log.ndjson>
git fly tower     status|notam|release|serve [arg] [--repo <dir>] [--remote <origin>] [--host 127.0.0.1] [--port 4720] [--token <secret>] [--zones z1,z2] [--kind ADVISORY] [--json]
git fly airspace  check|prove|compile|run <airspace.fbw|ir.json> [--root <dir>] [--out <file>] [--tla <dir>] [--smt <file.smt2>] [--adapter shell|dry-run] [--apply] [--no-soak] [--strict-map] [--require-proof] [--log <dir>] [--json]
```

---

## Project Layout

- [`SPEC.md`](./SPEC.md) — Complete v2.2 EBNF grammar, reuse semantics, Control Tower & VFR Go-Around spec, multi-airport `airspace.fbw` grammar, `T0`–`T9` formal proofs, `git fly` Git-native protocol (trailers, `refs/notes/fbw`, remote-CAS Tower, hooks, polyglot `T0`), 13-tool MCP server, and runtime semantics.
- [`bin/fbw.ts`](./bin/fbw.ts) & [`bin/git-fly.ts`](./bin/git-fly.ts) — Native CLI and `git fly` Git subcommand entrypoints (Node.js erasable TypeScript).
- [`src/`](./src/) — Canonical domain types (`FBW_VERSION` SSOT), lexer, parser, secure `use` loader, template/`auto_waves` expander, airspace compiler, Phase-1 expander, static Preflight checker, polyglot map grounder (JS/TS, Python, Go, Rust) & closed-loop `map-sync`, `T0`–`T6` and `T7`–`T9` formal provers + TLA+/SMT-LIB2 exporters, IR serializer/validator, git worktree sandbox, Control Tower + serverless Git remote-CAS Tower + loopback HTTP server, Git-native trailers/notes/verify/hooks (`src/git-native.ts`), Conductor runtime + En-Route airspace runner, NDJSON Flight Data Recorder, ASCII trace renderer, repo bootstrapper (`src/init.ts`), and zero-dep 13-tool MCP stdio server (`src/mcp.ts`).
- [`plugin/`](./plugin/) & [`.claude-plugin/`](./.claude-plugin/) — Publishable Antigravity plugin bundle (MCP server, skill, always-on rules, `PreToolUse` envelope lock guard) and Claude Code / IDE plugin manifests.
- [`examples/`](./examples/) — Grounded repository envelope ([`repo.envelope.fbw`](./examples/repo.envelope.fbw)), self-grounded codebase map ([`repo.map.fbw`](./examples/repo.map.fbw)), formally proven destination flight ([`proven-flight.fbw`](./examples/proven-flight.fbw)), v1.2 reuse dogfood flight ([`reuse-flight.fbw`](./examples/reuse-flight.fbw)) + shared library ([`examples/lib/`](./examples/lib/)), v2.0 multi-airport airspace mission ([`airspace.fbw`](./examples/airspace.fbw)), static flight ([`static-flight.fbw`](./examples/static-flight.fbw)), and generative fan-out flight ([`generative-flight.fbw`](./examples/generative-flight.fbw)).
- [`tests/`](./tests/) — End-to-end unit, v1.2 reuse/security, v2.0 Control Tower / live VFR Go-Around / multi-airport Git mission, v2.1 `fbw init` / MCP stdio / plugin hook, v2.2 `git fly` polyglot `T0` / proof-carrying commits / remote-CAS Tower / Git hooks, cross-artifact cohesion gate, formal prover, exporter, CLI, anti-forgery, and real git worktree runtime tests.

## License

[MIT](./LICENSE)

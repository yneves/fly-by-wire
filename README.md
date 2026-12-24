# Fly-by-Wire (`*.fbw`)

**A declarative progression language, grounded repository airspace mapper, exhaustive finite-state formal prover (with TLA+ & SMT-LIB2 exporters), and isolated Git worktree Conductor runtime for agentic software engineering.**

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

### 1. Ground the repository airspace map against real on-disk imports
```sh
pnpm run map:check
# MAP OK  map=fbw_core  zones=7  beacons=3  files=24  edges=18  undeclared=0
```

### 2. Formally prove a flight (or v1.2 reused `map_template` + `procedure` + `auto_waves` flight)
```sh
pnpm run prove:example
pnpm run prove:reuse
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

## CLI Reference

```sh
fbw map-check <map.fbw> [--repo <dir>] [--strict] [--json]
fbw prove     <flight.fbw|ir.json> [--map <map.fbw>] [--envelope <env.fbw>] [--repo <dir>] [--strict-map] [--out <proof.json>] [--tla <dir>] [--smt <file.smt2>] [--json]
fbw check     <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--json]
fbw compile   <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--out <ir.json>]
fbw run       <flight.fbw|ir.json> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--adapter shell|dry-run] [--log <dir>] [--no-soak] [--apply] [--enforce-stale] [--strict-map] [--require-proof] [--json]
fbw trace     <flight-log.ndjson>
```

---

## Project Layout

- [`SPEC.md`](./SPEC.md) — Complete v1.2 EBNF grammar, reuse semantics, static laws, diagnostic codes, IR/proof schemas, and runtime semantics.
- [`bin/fbw.ts`](./bin/fbw.ts) — CLI entrypoint (native Node.js erasable TypeScript).
- [`src/`](./src/) — Canonical domain types, lexer, parser, secure `use` loader, template/`auto_waves` expander, Phase-1 expander, static Preflight checker, map grounder, finite-state prover, TLA+/SMT-LIB2 exporters, IR serializer/validator, git worktree sandbox, Conductor runtime, NDJSON Flight Data Recorder, and ASCII trace renderer.
- [`examples/`](./examples/) — Grounded repository envelope ([`repo.envelope.fbw`](./examples/repo.envelope.fbw)), self-grounded codebase map ([`repo.map.fbw`](./examples/repo.map.fbw)), formally proven destination flight ([`proven-flight.fbw`](./examples/proven-flight.fbw)), v1.2 reuse dogfood flight ([`reuse-flight.fbw`](./examples/reuse-flight.fbw)) + shared library ([`examples/lib/`](./examples/lib/)), static flight ([`static-flight.fbw`](./examples/static-flight.fbw)), and generative fan-out flight ([`generative-flight.fbw`](./examples/generative-flight.fbw)).
- [`tests/`](./tests/) — End-to-end unit, v1.2 reuse/security, formal prover, exporter, CLI, anti-forgery, and real git worktree runtime tests.

## License

[MIT](./LICENSE)

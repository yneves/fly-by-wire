# `git fly` — Fly-by-Wire (`*.fbw`)

**Git-native flight control for agentic software engineering.**

`git fly` turns any Git repository into formally grounded, proof-carrying airspace — with zero IDE plugins, zero background daemons, and zero runtime dependencies. Put `git-fly` on your `PATH` and Git dispatches every command natively (`git fly init`, `git fly prove`, `git fly run`, `git fly verify`, `git fly tower`, `git fly hooks`, `git fly airspace`), backed by polyglot `T0` map grounding (JS/TS, Python, Go, Rust), exhaustive `T0`–`T9` formal provers (TLA+ & SMT-LIB2), `FBW-*` commit trailers + `refs/notes/fbw` proofs, and a serverless remote-CAS Control Tower over `refs/fbw/tower`.

Companion implementation to the interactive essay at [yneves.com/fly-by-wire](https://yneves.com/fly-by-wire).
Strict erasable TypeScript executed natively by Node.js ESM (`>= 22.18`). `fbw` ships as a backwards-compatible alias.

---

## 10-Second Start (`git fly`)

Install `git-fly` onto your `PATH` (plus optional portable global rules for Antigravity, Claude Code, or Codex) with one command:

```sh
git clone https://github.com/yneves/fly-by-wire.git
cd fly-by-wire
pnpm install

# Install `git-fly` + `fbw` shims to ~/.local/bin and global Antigravity rules (~/.gemini/config/rules/git-fly.md)
./scripts/install-git-fly.sh --agy

# Or install for Antigravity + Claude Code + Codex and bootstrap a target repo in one shot:
./scripts/install-git-fly.sh --all-rules --init /path/to/your-repo
```

Generic agent rules live in [`rules/git-fly.md`](./rules/git-fly.md) (`<= 4 KB`, risk-tiered `Tier 0 / 1 / 2` policy so read-only & non-Git prompts stay zero-overhead while multi-file/parallel edits enforce Control Tower clearance, worktrees, and proof-carrying landings). To share rules inside a repository, run `./scripts/install-git-fly.sh --repo-rules /path/to/your-repo`.

Bootstrap any **JS/TS, Python, Go, or Rust** repository in one command:

```sh
# 1. Scan real imports (Tarjan SCC condensation), generate grounded map + envelope + hooks + .gitattributes
git fly init --repo . --hooks --gitattributes --agent agy --cold claude

# 2. Prove a flight across all possible agent outcomes BEFORE spending tokens (T0-T6)
git fly prove fbw/starter-flight.fbw --envelope fbw/repo.envelope.fbw --map fbw/repo.map.fbw --repo . --strict-map

# 3. Fly inside isolated git worktrees, coordinate via Tower, and land proof-carrying commits
git fly fbw/starter-flight.fbw --tower --apply

# 4. Verify any commit or range completely offline (trailers + refs/notes/fbw + locks + T0 map)
git fly verify main..HEAD --require-proof
```

---

## Why `git fly`?

Coding agents are high-gain actuators operating over a shared Git repository. Prompting alone cannot bound concurrency, stop retry doom-loops, prevent silent scope drift across module boundaries, or guarantee that independent checks ran *after* the last edit — and bespoke IDE plugins fracture across editors and terminals.

Git is already the universal protocol every developer, agent, and CI runner speaks. `git fly` embeds **Score ↔ Conductor** directly into Git's native primitives:

1. **Airspace Map (`*.map.fbw`)** — Declares repository zones, blast-radius tiers, causal `depends` DAG, `restricted` no-fly zones, and verification `beacon`s, grounded against real on-disk polyglot imports (JS/TS/JSX/TSX, Python, Go, Rust) via `git fly map-check` & `git fly map-sync`.
2. **Flight Progression (`*.fbw`)** — Declares a monotonic safety `envelope`, a typed `destination` on the map (or `frame`), static `lane` or generative `lanes = over glob(...)` ownership registers, multi-rate inner-loop `pulse`, dissimilar `vote` quorum, and barline progression with bounded recovery (`reset`, `split`, `back`, `manual`, `abort`) and cadence (`~soak >> land >> wake`).
3. **Exhaustive Formal Prover (`git fly prove`)** — Model-checks the workflow's finite-state transition system across all possible agent outcomes *before* spending tokens, emitting a content-addressed **`flight-proof/v1`** certificate (plus optional **TLA+** `.tla`/`.cfg` and **SMT-LIB2** `QF_LIA` `.smt2` models for TLC / Z3).
4. **Proof-Carrying Commits (`FBW-*` Trailers + `refs/notes/fbw`)** — Every commit landed by `git fly run` stamps RFC-822 `FBW-*` trailers and attaches a structured `fbw-commit-proof/v1` JSON certificate onto `refs/notes/fbw` (replicable via `git push origin refs/notes/fbw`), verifiable offline with `git fly verify`.
5. **Serverless Control Tower (`refs/fbw/tower`) & Git Hooks (`git fly hooks`)** — Coordinates concurrent agents across local worktrees or across laptops and CI runners using only a standard Git remote (`git push --force-with-lease=refs/fbw/tower:<oid>`), enforced at commit and push boundaries by marker-delimited `pre-commit` / `pre-push` hooks and `.gitattributes` (`fbw-zone`, `fbw-tier`, `fbw-lock`).

---

## Verify This Repo (Dogfood Quickstart)

```sh
# Ground @yneves/fbw's own codebase map (strict) & run closed-loop map-sync
pnpm run map:check
pnpm run map:sync

# Formally prove single-airport flights (T0-T6) & multi-airport mission (T7-T9)
pnpm run prove:example
pnpm run prove:reuse
pnpm run prove:airspace

# Export TLA+ and SMT-LIB2 formal models for independent TLC / Z3 checking
git fly prove examples/proven-flight.fbw \
  --envelope examples/repo.envelope.fbw \
  --map examples/repo.map.fbw \
  --repo . --strict-map \
  --out proof.json --tla ./tla-out --smt ./flight.smt2

# Compile a frozen proof-carrying Flight IR & dry-run the Conductor
git fly compile examples/proven-flight.fbw \
  --envelope examples/repo.envelope.fbw \
  --map examples/repo.map.fbw \
  --repo . --strict-map --require-proof \
  --out flight.ir.json

git fly run flight.ir.json \
  --envelope examples/repo.envelope.fbw \
  --map examples/repo.map.fbw \
  --repo . --require-proof --strict-map \
  --adapter dry-run --no-soak

# Run strict erasable TypeScript check + full test suite + all proofs
pnpm run verify
```

---

## Reusable Charts, Procedures & `auto_waves()`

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

## Formal Airworthiness Theorems (`T0`–`T9`)

Semantic correctness of arbitrary software is undecidable; **flight airworthiness** over a finite `(map, envelope, destination, flight)` transition system is decidable and exhaustively verified by `git fly prove` and `git fly airspace prove`:

| Theorem | Property | What It Proves |
| :--- | :--- | :--- |
| **`T0_MAP_GROUNDING`** | Zero undeclared cross-zone imports | Real on-disk polyglot imports (JS/TS, Python, Go, Rust) match `map.depends` (`E_MAP_DRIFT`) |
| **`T1_TERMINATION`** | `AF (LANDED \| ABORTED \| MANUAL_HANDOFF)` | Acyclic state space; exact upper bounds on `maxSteps` and `maxLaneAttempts` |
| **`T2_WORST_CASE_BUDGET`** | `AG (cost <= envelope.budget)` | Exact worst-case spend across all retries (`reset`/`split`/`limit`) and `back` replays (micro-dollar precision) |
| **`T3_NO_UNVERIFIED_LANDING`** | `AG (LANDED -> required_beacons_fresh & mutated_zones_covered)` | Mutating a zone invalidates beacons covering that zone *and* all transitive `downstream` zones; `quorum majority` checks all inclusion-minimal passing subsets |
| **`T4_DESTINATION_COVERAGE`** | `AG (LANDED -> destination_reach_covered)` | Every reachable `LANDED` state covers every zone in `destination.reach` |
| **`T5_AIRSPACE_AND_DEPENDENCY_SAFETY`** | `AG (no_protected_touch & no_uncharted_owns & no_dep_race & (!LANDED -> repo_unmutated))` | Zero `restricted`/`preserve` or uncharted touches, zero concurrent races across `map.depends`, zero repo mutations on abort |
| **`T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE`** | `EF LANDED & AG (!terminal -> EX any)` | Concrete shortest witness reaches `LANDED` with zero deadlocked non-terminal states |
| **`T7_BACKWARD_COMPAT_AIRWAY`** | `AG (PARTIAL_ABORT -> all_landed_nonleaf_airways_expand_only_or_compensated)` | Downstream failure never strands an uncompensated breaking upstream contract |
| **`T8_DEADLOCK_FREE_SLOTS`** | `AG (slot_order_acyclic & bounded_ttl & cost <= budget) & EF LANDED` | Global topological airport slot order eliminates cross-tower deadlocks; worst-case spend (including rollbacks) stays inside budget |
| **`T9_MIXED_TRAFFIC_CONTAINMENT`** | `AG (VFR_DISTURBANCE -> (GO_AROUND_REVERIFIED \| CLEAN_ABORT))` | Unplanned VFR traffic at any airport triggers bounded `GO_AROUND` re-verification or clean abort — never a VFR-tainted `LANDED` state |

---

## Git-Native Plumbing (`git fly`)

### 1. Proof-Carrying Commits (`FBW-*` Trailers + `refs/notes/fbw`)
Every commit landed by `git fly run --apply` embeds RFC-822 trailers (`FBW-Flight`, `FBW-Lane`, `FBW-IR-Hash`, `FBW-Proof-Hash`, `FBW-Map-Hash`, `FBW-Theorems`, `FBW-Blast-Tier`) and attaches a structured `fbw-commit-proof/v1` JSON certificate onto **`refs/notes/fbw`**:

```sh
git fly verify main..HEAD --require-proof
git push origin refs/notes/fbw
```

### 2. Serverless Distributed Control Tower (`refs/fbw/tower` CAS)
Coordinate concurrent flights across worktrees, laptops, and CI runners using **only a standard Git remote** via atomic Compare-And-Swap (`git push --force-with-lease=refs/fbw/tower:<expectedOid>`), or run locally via `.git/fbw-tower/` + `refs/fbw/tower` (with optional loopback HTTP server `git fly tower serve`):

```sh
git fly tower status --remote origin
git fly tower notam "Release freeze" --kind FREEZE --zones core --remote origin
git fly run fbw/flight.fbw --tower-remote origin --apply
```

### 3. Git Hooks & `.gitattributes` (`git fly hooks`)
Enforce locked files, `T0` map grounding, diff LOC area rules, proof validity, and Control Tower `FREEZE` NOTAMs directly in Git's commit/push lifecycle — regardless of which editor, terminal, or coding agent made the edits:

```sh
git fly hooks install --repo . --gitattributes
git fly hooks status --repo .
git check-attr fbw-lock tests/spec/contract.test.ts   # fbw-lock: true
```

### 4. Multi-Airport Airspace Federation (`git fly airspace`)
Connect multiple repositories via versioned airways (`depends [schemas via "pkg:@acme/schemas"]`), book atomic topological EDCT slots across airport Towers (`T8`), enforce backward-compatible `expand_only` airways or compensating `alternate` rollback flights (`T7`), and handle unplanned VFR traffic via bounded `GO_AROUND` re-verification (`T9`).

---

## CLI Reference (`git fly`, alias `fbw`)

```sh
git fly --version [--json]
git fly <flight.fbw|mission.airspace.fbw> [run flags...]
git fly init      [--repo <dir>] [--agent agy|claude|grok|codex|shell] [--cold agy|claude|grok|codex|shell] [--out-dir fbw] [--hooks] [--gitattributes] [--force] [--json]
git fly hooks     install|status|uninstall|pre-commit|pre-push [--repo <dir>] [--out-dir fbw] [--gitattributes] [--remote origin] [--require-proof] [--force] [--json]
git fly verify    [rev-range] [--repo <dir>] [--envelope <env.fbw>] [--map <map.fbw>] [--out-dir fbw] [--require-proof] [--allow-override] [--json]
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

- [`SPEC.md`](./SPEC.md) — Complete v2.3 EBNF grammar, reuse semantics, Control Tower & VFR Go-Around spec, multi-airport `airspace.fbw` grammar, `T0`–`T9` formal proofs, `git fly` Git-native protocol (polyglot `T0`, proof-carrying trailers + `refs/notes/fbw`, serverless remote-CAS Tower, Git hooks & `.gitattributes`), and Conductor runtime semantics.
- [`bin/git-fly.ts`](./bin/git-fly.ts) & [`bin/fbw.ts`](./bin/fbw.ts) — Native `git fly` Git subcommand entrypoint and backwards-compatible `fbw` alias (Node.js erasable TypeScript).
- [`rules/git-fly.md`](./rules/git-fly.md) & [`scripts/install-git-fly.sh`](./scripts/install-git-fly.sh) — Generic `<= 4 KB` risk-tiered global/repo agent rule file and zero-dependency end-to-end installer (shims, Antigravity/Claude/Codex global rules, repo rules, and `--init` bootstrap + clean `--uninstall`).
- [`src/`](./src/) — Canonical domain types (`FBW_VERSION` SSOT), lexer, parser, secure `use` loader, template/`auto_waves` expander, airspace compiler, Phase-1 expander, static Preflight checker, polyglot map grounder (JS/TS, Python, Go, Rust) & closed-loop `map-sync`, `T0`–`T6` and `T7`–`T9` formal provers + TLA+/SMT-LIB2 exporters, IR serializer/validator, git worktree sandbox, Control Tower + serverless Git remote-CAS Tower + loopback HTTP server, Git-native trailers/notes/verify/hooks (`src/git-native.ts`), Conductor runtime + En-Route airspace runner, NDJSON Flight Data Recorder, ASCII trace renderer, and Tarjan SCC repository bootstrapper (`src/init.ts`).
- [`examples/`](./examples/) — Grounded repository envelope ([`repo.envelope.fbw`](./examples/repo.envelope.fbw)), self-grounded codebase map ([`repo.map.fbw`](./examples/repo.map.fbw)), formally proven destination flight ([`proven-flight.fbw`](./examples/proven-flight.fbw)), reusable dogfood flight ([`reuse-flight.fbw`](./examples/reuse-flight.fbw)) + shared library ([`examples/lib/`](./examples/lib/)), multi-airport airspace mission ([`airspace.fbw`](./examples/airspace.fbw)), static flight ([`static-flight.fbw`](./examples/static-flight.fbw)), and generative fan-out flight ([`generative-flight.fbw`](./examples/generative-flight.fbw)).
- [`tests/`](./tests/) — End-to-end unit, reuse/security, Control Tower / live VFR Go-Around / multi-airport Git mission, `git fly init` Tarjan SCC bootstrap, `git fly` polyglot `T0` / proof-carrying commits / remote-CAS Tower / Git hooks, cross-artifact cohesion gate, formal prover, exporter, CLI, anti-forgery, and real git worktree runtime tests.

## License

[MIT](./LICENSE)

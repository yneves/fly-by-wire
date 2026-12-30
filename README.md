# `git fly` — Fly-by-Wire (`*.fbw`)

**Git-native flight control for agentic software engineering.**

`git fly` adds formal guardrails to any Git repository so coding agents work in parallel without colliding, obey locked file rules, and land verified commits. It requires only **Git** and **Node.js `>= 22.18`** — with zero IDE plugins, zero background daemons, and zero runtime dependencies.

- **Companion interactive essay:** [yneves.com/fly-by-wire](https://yneves.com/fly-by-wire)
- **Implementation:** Strict erasable TypeScript executed natively by Node.js ESM (`fbw` ships as a compatible CLI alias).

---

## Core Concepts (Plain Definitions)

| Term | File / Ref | What It Does |
| :--- | :--- | :--- |
| **Airspace Map** | `*.map.fbw` | Groups repository files into zones, declares allowed cross-zone imports (`depends`), marks read-only `restricted` zones, and binds test `beacon`s. |
| **Safety Envelope** | `*.envelope.fbw` | Sets hard upper limits that no flight may weaken: parallel concurrency (`tension`), max diff size (`measure`), spend cap (`budget`), stale window (`stale`), minimum independent checks (`vote`), and read-only `lock` globs. |
| **Flight** | `*.fbw` | Defines the goal (`destination`), per-agent file ownership (`lane`), inner-loop checks (`pulse`), independent verification channels (`vote`), and step-by-step execution bars (`sequence`). |
| **Control Tower** | `refs/fbw/tower` | Coordinates concurrent flights on the same repo. Grants parallel clearance on disjoint zones and issues `HOLD` or `HOLD_FOR_WAKE` when zones overlap or depend on each other. |
| **Proof-Carrying Commit** | `FBW-*` + `refs/notes/fbw` | Attaches proof hashes as Git commit trailers and stores the full verification certificate in Git notes so anyone can audit commits offline. |

---

## 10-Second Start (`git fly`)

Clone the repo and run the installer to put `git-fly` (and `fbw`) on your `PATH`, with optional global agent rules for Antigravity, Claude Code, or Codex:

```sh
git clone https://github.com/yneves/fly-by-wire.git
cd fly-by-wire
pnpm install

# Install `git-fly` + `fbw` shims to ~/.local/bin and global Antigravity rules (~/.gemini/config/rules/git-fly.md)
./scripts/install-git-fly.sh --agy

# Or install global rules for Antigravity, Claude Code, and Codex and bootstrap a target repo in one step:
./scripts/install-git-fly.sh --all-rules --init /path/to/your-repo
```

Generic agent rules live in [`rules/git-fly.md`](./rules/git-fly.md) (`<= 4 KB`). They use a three-tier policy (`Tier 0 / 1 / 2`) so read-only questions and non-Git folders have zero overhead, while multi-file or parallel edits enforce Control Tower clearance, worktrees, and proof-carrying landings. To share rules inside a repository, run `./scripts/install-git-fly.sh --repo-rules /path/to/your-repo`.

Bootstrap any **JS/TS, Python, Go, or Rust** repository in four steps:

```sh
# 1. Scan real imports, merge import cycles via Tarjan SCC, and create map, envelope, hooks, and .gitattributes
git fly init --repo . --hooks --gitattributes --agent agy --cold claude

# 2. Prove the flight across all possible agent outcomes BEFORE spending tokens (T0-T6)
git fly prove .fly/starter-flight.fbw --envelope .fly/repo.envelope.fbw --map .fly/repo.map.fbw --repo . --strict-map

# 3. Run lanes in isolated git worktrees under Control Tower clearance and land proof-carrying commits
git fly .fly/starter-flight.fbw --tower --apply

# 4. Verify any commit or commit range completely offline (trailers, refs/notes/fbw, locks, and T0 map)
git fly verify main..HEAD --require-proof
```

---

## Why `git fly`?

Coding agents generate code faster than prompt instructions can govern. Prompts alone cannot cap concurrency, break retry loops, stop edits from crossing module boundaries, or guarantee that independent checks ran *after* the last edit. IDE plugins also break whenever work moves to a different editor, terminal, or CI runner.

Git is already the shared protocol every developer, agent, and CI pipeline speaks. `git fly` separates the **Score** (declarative `*.fbw` files) from the **Conductor** (the runtime host) and enforces every rule directly inside Git:

1. **Ground Architecture (`git fly map-check` & `git fly map-sync`):** Checks real imports on disk across JS/TS/JSX/TSX, Python, Go, and Rust against your `*.map.fbw` zone graph. Fails closed on undeclared cross-zone imports (`E_MAP_DRIFT`).
2. **Prove Before Takeoff (`git fly prove`):** Exhaustively model-checks the workflow's finite-state graph across every possible agent outcome before spending tokens. Emits a content-addressed `flight-proof/v1` certificate plus optional TLA+ (TLC) and SMT-LIB2 (Z3) models.
3. **Isolate & Coordinate (`git fly run` & `git fly tower`):** Runs each lane in a detached `git worktree` and clean `env -i` environment. Coordinates parallel sessions through a local or serverless remote-CAS Control Tower (`refs/fbw/tower`).
4. **Enforce at Git Boundaries (`git fly hooks` & `git fly verify`):** Blocks locked-file edits, import drift, and pushes during Tower `FREEZE` alerts via `pre-commit` and `pre-push` hooks. Verifies landed `FBW-*` trailers and `refs/notes/fbw` certificates offline.

---

## Verify This Repo (Self-Hosted Quickstart)

Run these commands inside this repository to see every gate execute against `@yneves/fbw` itself:

```sh
# Ground @yneves/fbw's own codebase map (strict) and check for drift
pnpm run map:check
pnpm run map:sync

# Prove single-airport flights (T0-T6) and the multi-airport mission (T7-T9)
pnpm run prove:example
pnpm run prove:reuse
pnpm run prove:airspace

# Export standalone TLA+ and SMT-LIB2 models for independent TLC / Z3 checks
git fly prove examples/proven-flight.fbw \
  --envelope examples/repo.envelope.fbw \
  --map examples/repo.map.fbw \
  --repo . --strict-map \
  --out proof.json --tla ./tla-out --smt ./flight.smt2

# Compile a frozen proof-carrying Flight IR and dry-run the Conductor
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

# Run strict TypeScript check, full test suite, map checks, and all proofs
pnpm run verify
```

---

## Reusable Charts, Procedures & `auto_waves()`

Define shared `envelope`, `pulse`, `vote`, `map_template`, and `procedure` blocks once and import them across flights with repo-contained `use` statements. All reuse primitives expand deterministically in Phase 1 into standard `flight-ir/v1`, so the formal prover verifies every expanded flight identically:

```fbw
use "./lib/gates.fbw" { envelope standard_repo, pulse fast, vote standard_verify }
use "./lib/charts.fbw" as charts
use "./lib/procedures.fbw" as proc

map fbw_from_template from charts.layered_compiler(...)

flight reuse_self_test in standard_repo {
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

Proving arbitrary software behavior is undecidable. Proving **flight airworthiness** over a finite `(map, envelope, destination, flight)` transition system is decidable. `git fly prove` verifies `T0`–`T6` for single repositories, and `git fly airspace prove` verifies `T7`–`T9` for multi-repository missions:

| Theorem | Property | What It Guarantees Before Takeoff |
| :--- | :--- | :--- |
| **`T0_MAP_GROUNDING`** | Zero undeclared cross-zone imports | Real polyglot imports on disk (JS/TS, Python, Go, Rust) match `map.depends` (`E_MAP_DRIFT`). |
| **`T1_TERMINATION`** | `AF (LANDED \| ABORTED \| MANUAL_HANDOFF)` | The workflow always terminates; computes exact upper bounds for `maxSteps` and `maxLaneAttempts`. |
| **`T2_WORST_CASE_BUDGET`** | `AG (cost <= envelope.budget)` | Worst-case spend across all retries (`reset`/`split`/`limit`) and `back` replays stays within budget (micro-dollar precision). |
| **`T3_NO_UNVERIFIED_LANDING`** | `AG (LANDED -> required_beacons_fresh & mutated_zones_covered)` | Every mutation invalidates beacons covering that zone and all downstream zones; `quorum majority` checks every minimal passing subset. |
| **`T4_DESTINATION_COVERAGE`** | `AG (LANDED -> destination_reach_covered)` | Every reachable `LANDED` state covers every zone listed in `destination.reach`. |
| **`T5_AIRSPACE_AND_DEPENDENCY_SAFETY`** | `AG (no_protected_touch & no_uncharted_owns & no_dep_race & (!LANDED -> repo_unmutated))` | Zero `restricted`/`preserve` or uncharted touches, zero concurrent races across `map.depends`, and zero repo changes on abort. |
| **`T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE`** | `EF LANDED & AG (!terminal -> EX any)` | Emits a concrete shortest path to `LANDED` and proves zero non-terminal deadlocks exist. |
| **`T7_BACKWARD_COMPAT_AIRWAY`** | `AG (PARTIAL_ABORT -> all_landed_nonleaf_airways_expand_only_or_compensated)` | Downstream failure never leaves an uncompensated breaking change in an upstream repository. |
| **`T8_DEADLOCK_FREE_SLOTS`** | `AG (slot_order_acyclic & bounded_ttl & cost <= budget) & EF LANDED` | Global topological slot ordering eliminates cross-repo deadlocks; worst-case spend (including rollbacks) stays within budget. |
| **`T9_MIXED_TRAFFIC_CONTAINMENT`** | `AG (VFR_DISTURBANCE -> (GO_AROUND_REVERIFIED \| CLEAN_ABORT))` | Unplanned commits at any repo trigger bounded `GO_AROUND` re-verification or a clean abort — never a stale landing. |

---

## Git-Native Plumbing (`git fly`)

### 1. Proof-Carrying Commits (`FBW-*` Trailers & `refs/notes/fbw`)
Each commit landed by `git fly run --apply` carries RFC-822 trailers (`FBW-Flight`, `FBW-Lane`, `FBW-IR-Hash`, `FBW-Proof-Hash`, `FBW-Map-Hash`, `FBW-Theorems`, `FBW-Blast-Tier`) and stores a `fbw-commit-proof/v1` JSON certificate on **`refs/notes/fbw`**:

```sh
git fly verify main..HEAD --require-proof
git push origin refs/notes/fbw
```

### 2. Serverless Distributed Control Tower (`refs/fbw/tower`)
Coordinate concurrent flights across worktrees, laptops, and CI runners using only a standard Git remote. Each state transition pushes atomically via Compare-And-Swap (`git push --force-with-lease=refs/fbw/tower:<expectedOid>`), records `ownerHost` to keep PID reaping host-scoped, and supports automatic remote resolution via `git fly tower remote auto --global` or `FBW_TOWER_REMOTE=auto` (with `--local` for offline work):

```sh
git fly tower remote origin                    # per-repo remote CAS Tower (or `auto --global`)
git fly tower status                           # auto-uses configured remote; pass --local offline
git fly tower notam "Release freeze" --kind FREEZE --zones core --remote origin
git fly run .fly/flight.fbw --tower-remote origin --apply
```

### 3. Git Hooks & `.gitattributes` (`git fly hooks`)
Enforce locked files, `T0` map grounding, diff LOC caps, proof integrity, and Control Tower `FREEZE` alerts directly during `git commit` and `git push` — regardless of which editor, terminal, or coding agent made the edits:

```sh
git fly hooks install --repo . --gitattributes
git fly hooks status --repo .
git check-attr fbw-lock tests/spec/contract.test.ts   # fbw-lock: true
```

### 4. Multi-Repo Federation (`git fly airspace`)
Connect coupled repositories through versioned airways (`depends [schemas via "pkg:@acme/schemas"]`). The En-Route Conductor books atomic topological slots across airport Towers (`T8`), verifies backward-compatible `expand_only` checks or compensating `alternate` rollbacks (`T7`), and handles external commits through bounded `GO_AROUND` re-verification (`T9`).

### 5. Opt-In Signed Attestations & Zero-Build CI (`git fly attest`, `.fbw/gates.json`)
Adopt progressive verification tiers with zero external dependencies: **L0** coordination -> **L1** unsigned `fbw-receipt/v1` notes -> **L2** OpenSSH-signed (`ssh-sshsig/v1`, namespace `fbw-receipt-v1`) clean-worktree attestations bound to exact `treeSha` + `.fbw/gates.json` (`fbw-gates/v1`, path and zone+downstream scoped) -> **L3** clean-room container or peer-host execution via `$FBW_WORKTREE`. GitHub Actions can verify signed commits in seconds without re-running builds:

```sh
git fly attest HEAD --sign --push-notes
git fly verify origin/main..HEAD --fetch-notes --require-signed --allowed-signers .fbw/allowed_signers
```

---

## CLI Reference (`git fly`, alias `fbw`)

```sh
git fly --version [--json]
git fly <flight.fbw|mission.airspace.fbw> [run flags...]
git fly init      [--repo <dir>] [--agent agy|claude|grok|codex|shell] [--cold agy|claude|grok|codex|shell] [--out-dir .fly] [--hooks] [--gitattributes] [--attest] [--ci-verify] [--sign-key <path>] [--principal <id>] [--force] [--json]
git fly hooks     install|status|uninstall|pre-commit|pre-push [--repo <dir>] [--out-dir .fly] [--gitattributes] [--remote origin] [--require-proof] [--strict-loc] [--force] [--json]
git fly verify    [rev-range] [--repo <dir>] [--remote <origin>] [--fetch-notes] [--require-signed] [--allowed-signers <file>] [--gates <file>] [--require-cmd <cmd>] [--envelope <env.fbw>] [--map <map.fbw>] [--out-dir .fly] [--require-proof] [--allow-override] [--json]
git fly attest    [rev] [--cmd <cmd>] [--gates <file>] [--all-gates] [--sign] [--no-sign] [--sign-key <path>] [--principal <id>] [--env-tag <tag>] [--push-notes] [--remote <origin>] [--local] [--repo <dir>] [--json]
git fly map-check <map.fbw> [--repo <dir>] [--strict] [--json]
git fly map-sync  <map.fbw> [--repo <dir>] [--apply] [--json]
git fly prove     <flight.fbw|ir.json> [--map <map.fbw>] [--envelope <env.fbw>] [--repo <dir>] [--strict-map] [--out <proof.json>] [--tla <dir>] [--smt <file.smt2>] [--json]
git fly check     <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--json]
git fly compile   <flight.fbw> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--strict-map] [--require-proof] [--out <ir.json>]
git fly run       <flight.fbw|ir.json> [--envelope <env.fbw>] [--map <map.fbw>] [--repo <dir>] [--adapter shell|dry-run] [--tower] [--tower-remote origin] [--max-go-arounds <n>] [--lease-ttl <ms>] [--no-git-notes] [--log <dir>] [--no-soak] [--apply] [--enforce-stale] [--strict-map] [--require-proof] [--json]
git fly trace     <flight-log.ndjson>
git fly lane      open|adopt|list|land|clean [id] [--zones z1,z2] [--worktree <path>] [--base HEAD] [--message <msg>] [--verify-cmd <cmd>] [--audit-hash <h>] [--receipt] [--attest] [--sign] [--sign-key <path>] [--principal <id>] [--env-tag <tag>] [--gates <file>] [--push] [--no-rebase] [--allow-large] [--keep-worktree] [--owner <tok>] [--pid <n>] [--bind-pid] [--lease-ttl <ms>] [--remote <origin>] [--local] [--force] [--repo <dir>] [--json]
git fly tower     status|clear|renew|handoff|check|run|land|log|fleet|remote|notam|release|serve [arg] [--repo <dir>] [--remote <origin>] [--local] [--global] [--root <dir>] [--host 127.0.0.1] [--port 4720] [--token <secret>] [--zones z1,z2] [--upstream u1,u2] [--replace id1,id2] [--owner <tok>] [--to <id>] [--to-owner <tok>] [--pid <n>] [--bind-pid] [--lease-ttl <ms>] [--max-hold <ms>] [--wait] [--no-wait] [--wait-timeout <ms>] [--poll-ms <ms>] [--message <msg>] [--verify-cmd <cmd>] [--audit-hash <h>] [--receipt] [--attest] [--sign] [--sign-key <path>] [--principal <id>] [--env-tag <tag>] [--gates <file>] [--push] [--no-rebase] [--allow-large] [--limit <n>] [--flight <id>] [--prune-expired] [--all] [--max-depth <n>] [--strict] [--force] [--kind ADVISORY] [--json] [-- <cmd...>]
git fly airspace  check|prove|compile|run <airspace.fbw|ir.json> [--root <dir>] [--out <file>] [--tla <dir>] [--smt <file.smt2>] [--adapter shell|dry-run] [--apply] [--no-soak] [--strict-map] [--require-proof] [--log <dir>] [--json]
```

---

## Project Layout

- [`SPEC.md`](./SPEC.md) — Normative grammar (EBNF), compile-time rules, formal theorem definitions (`T0`–`T9`), Control Tower & multi-repo federation protocol, Git-native trailers/notes/hooks spec, and Conductor runtime semantics.
- [`bin/git-fly.ts`](./bin/git-fly.ts) & [`bin/fbw.ts`](./bin/fbw.ts) — Primary `git fly` Git subcommand entrypoint and backwards-compatible `fbw` alias.
- [`rules/git-fly.md`](./rules/git-fly.md) & [`scripts/install-git-fly.sh`](./scripts/install-git-fly.sh) — Generic `<= 4 KB` risk-tiered agent rule file and zero-dependency end-to-end installer (CLI shims, Antigravity/Claude/Codex global rules, shared repo rules, `--init` bootstrap, and `--uninstall`).
- [`src/`](./src/) — Compiler, polyglot map grounder, `T0`–`T9` formal provers, TLA+/SMT-LIB2 exporters, IR validator, git worktree sandbox, local & remote-CAS Control Tower, Git trailers/notes/hooks (`src/git-native.ts`), Conductor runtime, Flight Data Recorder, trace renderer, and Tarjan SCC repo bootstrapper (`src/init.ts`).
- [`examples/`](./examples/) — Grounded repository envelope ([`repo.envelope.fbw`](./examples/repo.envelope.fbw)), self-grounded map ([`repo.map.fbw`](./examples/repo.map.fbw)), proven flights ([`proven-flight.fbw`](./examples/proven-flight.fbw), [`reuse-flight.fbw`](./examples/reuse-flight.fbw), [`static-flight.fbw`](./examples/static-flight.fbw), [`generative-flight.fbw`](./examples/generative-flight.fbw)), reusable library ([`examples/lib/`](./examples/lib/)), and multi-airport mission ([`airspace.fbw`](./examples/airspace.fbw)).
- [`tests/`](./tests/) — End-to-end unit, reuse/security, Control Tower / VFR `GO_AROUND` / multi-repo mission, `git fly init`, `git fly` plumbing, portable rules/installer, cohesion, formal prover, exporter, CLI, anti-forgery, and real git worktree runtime tests.

## License

[MIT](./LICENSE)

# Fly-by-Wire Progression Language (`*.fbw`) — Specification v2.2

`*.fbw` is a Git-native declarative **progression language** (`git fly` / `fbw`) for agentic software engineering, paired with a deterministic **Preflight Compiler**, an **Exhaustive Formal Prover** (`git fly prove`), **Polyglot Map Grounding & Closed-Loop Sync** (`git fly map-check`, `git fly map-sync` across JS/TS, Python, Go, and Rust), **Proof-Carrying Git Commits** (`FBW-*` trailers, `refs/notes/fbw`, `git fly verify`), a **Git-Native & Serverless Remote-CAS Control Tower** (`git fly tower` over `refs/fbw/tower`), **Git Enforcement Hooks** (`git fly hooks`), **Multi-Airport Airspace Federation** (`git fly airspace`), a **Repository Auto-Bootstrapper** (`git fly init`), a **Zero-Dependency 13-Tool MCP Stdio Server** (`git fly mcp`), and the **Conductor Runtime Host** (`git fly run`).

It borrows **structure** from musical progression (horizontal barlines, polyphonic chords, multi-rate counterpoint, harmonic tension, explicit rests, and bounded voltas) and **vocabulary** from aviation and systems engineering (`envelope`, `map`, `zone`, `beacon`, `destination`, `flight`, `frame`, `lane`, `lanes`, `pulse`, `vote`, `bar`, `freeze`, `under`, `on flutter`, `on shock`, `on clash`, `manual`, `abort`, `~soak`, `land`, `wake`).

The core separation mirrors **GitHub Actions YAML ↔ Actions Runner** — or **Score ↔ Conductor**:
- **Coding agents** are improvising players inside a bounded bar.
- **The `.map.fbw` file** defines the repository airspace (zones, blast-radius tiers, causal `depends` DAG, `restricted` no-fly airspace, and `beacon` sensor coverage), grounded against real on-disk files and polyglot imports (JS/TS/JSX/TSX, Python, Go, Rust).
- **The `.fbw` file** defines the envelope, typed `destination` on the map, file ownership registers, multi-rate pulse, barlines, voting harmony, and recovery transitions.
- **The Preflight Compiler & Prover (`fbw prove`)** exhaustively model-checks the workflow's finite-state transition system across all possible agent outcomes, emits a content-addressed **`flight-proof/v1`** certificate (and optional **TLA+ / SMT-LIB2** models for TLC / Z3), and seals the proof into **`flight-ir/v1`** before takeoff.
- **The Conductor Runtime (`fbw run`)** re-verifies the proof and executes the frozen IR across real git worktrees, `env -i` sandboxes, SHA-256 lock monitors, error-hash flutter breakers, diff-LOC area-rule guards, dissimilar multi-channel voting, serial merge queues, and an append-only NDJSON Flight Data Recorder.

---

## 1. EBNF Grammar

```ebnf
program       ::= ( use_decl | envelope_decl | map_template_decl | map_decl | procedure_decl | pulse_decl | vote_decl | flight_decl )* EOF

use_decl      ::= "use" STRING ( "as" IDENT | "{" import_item ( "," import_item )* "}" )?
import_item   ::= import_kind? IDENT ( "as" IDENT )?
import_kind   ::= "envelope" | "map" | "map_template" | "procedure" | "pulse" | "vote"
qual_ident    ::= IDENT ( "." IDENT )?

envelope_decl ::= "envelope" IDENT "{" envelope_item* "}"
envelope_item ::= "tension" "<=" NUMBER
                | "measure" "<=" NUMBER "loc"?
                | "budget"  "<=" BUDGET
                | "vote"    ">=" NUMBER "dissimilar"?
                | "stale"   "<=" DURATION
                | "lock"    string_or_list

map_template_decl ::= "map_template" IDENT "(" param_list? ")" "{" map_template_item* "}"
map_template_item ::= "zone" IDENT ref_or_str_list zone_mod*
                    | "beacon" IDENT "kind" IDENT "covers" ident_or_list ( "min" PERCENT )?

map_decl      ::= "map" IDENT "{" map_item* "}"
                | "map" IDENT "from" qual_ident "(" map_arg_list? ")" ( "{" map_item* "}" )?
map_arg_list  ::= IDENT ":" string_or_list ( "," IDENT ":" string_or_list )*
map_item      ::= "zone" IDENT string_or_list zone_mod*
                | "beacon" IDENT "kind" IDENT "covers" ident_or_list ( "min" PERCENT )?
zone_mod      ::= "tier" IDENT | "depends" ident_or_list | "restricted"

procedure_decl ::= "procedure" IDENT "(" param_list? ")" "{" seq_entry* "}"
param_list     ::= IDENT ( "," IDENT )*

flight_decl   ::= "flight" IDENT ( "in" qual_ident )? "{" flight_item* "}"
flight_item   ::= inline_env
                | frame_decl
                | dest_decl
                | lane_decl
                | lanes_decl
                | pulse_decl
                | vote_decl
                | sequence_decl

inline_env    ::= "envelope" "{" envelope_item* "}"

frame_decl    ::= "frame" "{" frame_item* "}"
frame_item    ::= "intent"   STRING
                | "exclude"  string_or_list
                | "disprove" STRING

dest_decl     ::= "destination" IDENT "on" qual_ident "{" dest_item* "}"
dest_item     ::= "reach"    ident_or_list
                | "preserve" ident_or_list
                | "require"  "beacons" ident_or_list
                | "intent"   STRING
                | "exclude"  string_or_list
                | "disprove" STRING

lane_decl     ::= "lane" IDENT lane_body
lanes_decl    ::= "lanes" IDENT "=" "over" source "as" IDENT lane_body
source        ::= "glob" "(" STRING ( "," ( "max" ":" NUMBER | "allow_empty" ":" BOOL ) )* ")"
                | "list" "[" ( STRING ( "," STRING )* )? "]"
lane_body     ::= "{" lane_item* "}"
lane_item     ::= "agent"  STRING
                | "family" STRING
                | "owns"   ref_or_str_list
                | "reads"  ref_or_str_list
                | "budget" BUDGET
                | "cmd"    STRING

pulse_decl    ::= "pulse" IDENT "{" pulse_item* "}"
pulse_item    ::= "cmd" STRING
                | "every" DURATION
                | "timeout" DURATION
                | "quarantine_flakes"
                | "error_hash" "<=" NUMBER

vote_decl     ::= "vote" IDENT "{" vote_item* "}"
vote_item     ::= "quorum" IDENT
                | "channel" IDENT STRING ( "beacon" IDENT | "min" PERCENT | "blind" )*

sequence_decl ::= "sequence" "{" seq_entry* "}"
                | "sequence" "from" qual_ident "(" proc_arg_list? ")"
proc_arg_list ::= IDENT ":" proc_arg_val ( "," IDENT ":" proc_arg_val )*
proc_arg_val  ::= auto_waves_expr | ident_list | STRING | DURATION | qual_ident
seq_entry     ::= bar_decl | waves_decl
waves_decl    ::= "waves" ( auto_waves_expr | IDENT ) bar_mods handler*
auto_waves_expr ::= "auto_waves" "(" ( auto_waves_opt ( "," auto_waves_opt )* )? ")"
auto_waves_opt ::= "from" ":" qual_ident
                 | "lanes" ":" ident_or_list
                 | "exclude" ":" ident_or_list
                 | "window" ":" NUMBER
                 | "mode" ":" ( "parallel" | "freeze_roots" )

bar_decl      ::= "bar" NUMBER? ":" bar_body
bar_body      ::= "freeze" IDENT bar_mods handler*
                | "~" "soak" "(" ( DURATION | IDENT ) ")" ( ">>" cadence_step )*
                | "(" IDENT ( "||" IDENT )* ")" bar_mods handler*
                | qual_ident ( "||" IDENT )* bar_mods handler*
bar_mods      ::= ( "window" "<=" NUMBER )? ( "under" qual_ident )?
cadence_step  ::= "land" "(" IDENT ( "," "packet" ":" IDENT )? ")"
                | "wake" "(" ( wake_opt ( "," wake_opt )* )? ")"
wake_opt      ::= "subtract" ":" IDENT | "distill" ":" ( STRING | IDENT )

handler       ::= "on" event "->" action
event         ::= "flutter" | "shock" | "clash" | "limit" "(" NUMBER ")"
action        ::= ( "reset" | "back" ) ( "bar" NUMBER? | "prev" ) ( "max" NUMBER )?
                | "split" "<=" NUMBER ( "max" NUMBER )?
                | "manual"
                | "abort"

string_or_list  ::= STRING | "[" ( STRING ( "," STRING )* )? "]"
ident_list      ::= "[" ( IDENT  ( "," IDENT  )* )? "]"
ident_or_list   ::= IDENT  | ident_list
ref_or_str_list ::= ( STRING | IDENT ) | "[" ( ( STRING | IDENT ) ( "," ( STRING | IDENT ) )* )? "]"
```

Tokens:
- `# ...` and `// ...` line comments.
- `DURATION`: `<number>(ms|s|m|h)` (e.g., `60s`, `5m`, `24h`).
- `PERCENT`: `<number>%` (e.g., `80%`).
- `BUDGET`: `$<number>` (e.g., `$1.50`).

---

## 2. Static & Generative Workflows

### Static (`lane`)
Explicitly declares a single named voice with concrete `owns` and `reads` paths:

```text
lane auth {
  agent  "coder"
  owns   ["src/auth/refresh.ts"]
  reads  [types]
  budget $2.00
  cmd    "node scripts/auth.mjs"
}
```

### Generative (`lanes ... = over ...`)
A pure **Phase-1 Expander** runs before static Preflight checking:
- `over glob("<pattern>", max: N)` enumerates matching repository files in deterministic sorted order (skipping `.git`, `node_modules`, `dist`, `.fbw`, `.next`, `coverage`), caps at `max`, and binds each path to `as <var>`.
- `over list["a.ts", "b.ts"]` binds an explicit ordered list.
- Each generated lane is materialized as `<group>[0]`, `<group>[1]`, ... with concrete `owns` and `reads`, and recorded under `expansions` in the compiled IR.
- The resulting expanded flight is verified by the **exact same** static Preflight Checker as static scores.

### Modular Reuse & Automatic DAG Wave Synthesis (v1.2)
All v1.2 reuse primitives expand **totally and deterministically in Phase-1** before `expandFlight`, `checkFlight`, `proveFlight` (`T0`–`T6`), Z3 SMT-LIB2, and TLA+ TLC — keeping `flight-ir/v1` unchanged and verifying every synthesized schedule with the exact same formal prover:

- **`use` imports (`src/loader.ts`):** Share top-level `envelope`, `map`, `map_template`, `procedure`, `pulse`, and `vote` blocks via bare (`use "./lib/gates.fbw"`), aliased (`use "./lib/charts.fbw" as charts`), or selective (`use "./lib/gates.fbw" { pulse fast, vote standard_verify }`) imports. Enforces repository-root `fs.realpathSync` containment (blocking `..`, absolute paths, non-`.fbw` files, and external symlinks with `E_LOCK_VIOLATION`), cycle detection + max depth `16` (`E_IMPORT_CYCLE`), diamond memoization, and CLI `--envelope` / `--map` authority supremacy.
- **`map_template` & `map ... from ...` (`src/templates.ts`):** Parameterize reusable repository chart archetypes by zone path globs and instantiate them into concrete `MapAst` definitions (with optional extra `zone` / `beacon` overrides), then ground them normally with `fbw map-check --strict`.
- **Parameterized `procedure` & `sequence from ...` (`src/templates.ts`):** Define non-recursive, declarative flight patterns using auto-numbered `bar:` entries and symbolic `reset bar` / `back prev` handlers.
- **`waves auto_waves(...)` (`src/templates.ts`):** Synthesizes minimal-depth deterministic parallel bars from `map.zones[*].depends` using Kahn topological layering (breaking ties by lane declaration order, capping parallel bar `window <= min(|wave|, envelope.tension)`, and optionally emitting a single Wave-0 root as `freeze` under `mode: freeze_roots`). Rejects cyclic zone graphs (`E_MAP_CYCLE`) and uncharted lanes (`E_TEMPLATE_ERROR`).

---

## 3. Static Compile-Time Laws & Diagnostic Codes

| Code | Law | Trigger |
| :--- | :--- | :--- |
| `E_SYNTAX` | Valid grammar | Malformed token, missing delimiter, invalid handler event/action, non-boolean `allow_empty`, or unknown directive. |
| `E_DUPLICATE_DECL` | Unique names | Duplicate `frame`, `envelope`, `sequence`, lane, group, pulse, vote, or bar number. |
| `E_IR_INVALID` / `E_IR_TAMPERED` | Frozen IR integrity | Invalid `flight-ir/v1` structure or mismatched `irHash` when running compiled `.json` IR. |
| `E_EMPTY_EXPANSION` | Non-empty fan-out | `over glob(...)` matches 0 files (without `allow_empty: true`) or `over list[]` is empty. |
| `E_FRAME_MISSING` | Wrong-Goal / CFIT Guard | Missing or empty `frame.intent`, `frame.exclude`, or `frame.disprove`. |
| `E_ENVELOPE_WEAKENED` | Monotonic Key Lattice | Flight raises `tension`, `measure`, `budget`, or `stale`, lowers `vote >= K` dissimilarity, sets non-positive bounds, or lane budgets exceed `envelope.budget`. Locks are strictly unioned. |
| `E_LOCK_VIOLATION` | Read-only spec tests | Any lane's `owns` overlaps an `envelope.lock` glob. |
| `E_OWNERSHIP_COLLISION` | Disjoint Voice-Leading | Two concurrent lanes in a bar have overlapping mutable `owns` globs (`globsMayOverlap`, including intra-segment `**`). |
| `E_SINGLE_SENSOR` | Dissimilar Quorum (no MCAS) | Any `vote` declares fewer than `envelope.minVoteChannels` (default `2`) **distinct** channel kinds, or a mutating sequence lacks a `vote` bar after mutations and before landing. |
| `E_TENSION_EXCEEDED` | WIP Alpha-Limiter | A parallel bar's effective concurrency (`window ?? targetCount`) exceeds `envelope.tension`. |
| `E_UNBOUNDED_LOOP` | Bounded Voltas | `reset`/`back`/`split` omits finite `max >= 1`, `reset bar N` targets a different bar, `back bar N` targets `>= currentBar`, bar numbers are not strictly increasing, `limit(K)` has `K < 1`, or `window < 1`. |
| `E_UNKNOWN_REF` | Sound bindings | Undeclared `flight ... in <envelope>` (or mismatched `--envelope`), map/zone/beacon reference, lane, group, pulse, vote, or bar number; mixing a `vote` inside a parallel lane chord; or non-lane `freeze` target. |
| `E_MAP_CYCLE` | Acyclic Airspace DAG | `map` zone `depends` edges contain a self-loop or directed cycle. |
| `E_MAP_DRIFT` | Grounded Map Parity | On-disk relative import crosses from zone A to zone B without `depends [B]`, or compiled IR `mapHash` mismatches `--map`. |
| `E_MAP_EMPTY_ZONE` | Strict Zone Grounding | Under `--strict` / `--strict-map`, a declared `map` zone matches 0 files on disk. |
| `E_PROOF_FAILED` | Airworthiness Proof | Exhaustive model checker (`fbw prove`) refuted one or more formal theorems (`T0`–`T6`) with a concrete counterexample trace. |
| `E_PROOF_STATE_LIMIT` | Bounded Verification | Finite-state exploration exceeded `maxStates` without concluding (`INCONCLUSIVE`; fail-closed). |
| `E_IMPORT_CYCLE` | Acyclic Module Imports | Recursive `use` import cycle or import chain depth exceeding `MAX_IMPORT_DEPTH` (`16`). |
| `E_TEMPLATE_ERROR` | Total Declarative Templates | Missing/unknown/empty `map_template` or `procedure` argument, wrong parameter type, ambiguous selective import, invalid `back prev` on bar 1, or uncharted lane in `auto_waves()`. |
| `E_TOWER_HOLD` | Gate Hold / EDCT Separation | Control Tower denied pre-takeoff zone clearance (`HOLD` on direct zone overlap or `HOLD_FOR_WAKE` on causal upstream/downstream conflict). |
| `E_TOWER_CONFLICT` | Atomic Tower / Wave Safety | Tower lock/state conflict, invalid flight ID, or explicit airspace wave scheduling multiple concurrent legs on the same airport. |
| `E_AIRSPACE_CYCLE` | Acyclic Multi-Airport DAG | `airspace` airport `depends` edges or `mission` leg `after` edges form a cycle or violate topological wave ordering. |
| `E_AIRWAY_BROKEN` | Versioned Airway Integrity | Empty airway `via` contract, failed `compat_cmd` / `publish_cmd`, or missing published `artifact`. |
| `E_AIRSPACE_PROOF_FAILED` | Multi-Airport Airworthiness | Exhaustive En-Route Airspace Prover (`fbw airspace prove`) refuted `T7`–`T9` with a concrete counterexample. |
| `E_GO_AROUND_EXHAUSTED` | Bounded VFR Recovery | Concurrent or VFR traffic on `main` exceeded `max_go_arounds`, aborting cleanly without mutating the repository (`T5`/`T9`). |

---

## 4. Map Grounding, Formal Proof (`flight-proof/v1`) & External Solver Exports

While semantic correctness of arbitrary software is undecidable, **flight airworthiness** over a finite `(map, envelope, destination, flight)` transition system is decidable and exhaustively verified by `fbw prove`:

1. **`T0_MAP_GROUNDING`**: Parses real on-disk relative imports (`import`/`export`/`require`) across matched zone files and proves zero undeclared cross-zone dependencies (`E_MAP_DRIFT`).
2. **`T1_TERMINATION`** (`AF (LANDED | ABORTED | MANUAL_HANDOFF)`): 3-color DFS proves acyclicity over all reachable `(pc, backCounts, coveredMask, freshMask, ckpts)` states and computes exact worst-case `maxSteps` and `maxLaneAttempts`.
3. **`T2_WORST_CASE_BUDGET`** (`AG (cost <= envelope.budget)`): Exact longest-path DP across **all** nested retries (`reset`/`split`/`limit`) and `back` replays proves worst-case spend stays within `envelope.budget` (and rejects unbounded lanes when a budget cap is set).
4. **`T3_NO_UNVERIFIED_LANDING`** (`AG (LANDED -> required_beacons_fresh)`): Every mutating bar invalidates beacons covering mutated zones AND all transitive `downstream` zones on `map.depends`; `quorum majority` branches over all inclusion-minimal passing channel subsets so no required beacon can be bypassed or stale at `LANDED`.
5. **`T4_DESTINATION_COVERAGE`** (`AG (LANDED -> destination.reach covered)`): Every reachable `LANDED` state covers every zone declared in `destination.reach`.
6. **`T5_AIRSPACE_AND_DEPENDENCY_SAFETY`**: Zero `restricted` or `destination.preserve` touches, zero uncharted `owns` when flying on a map, zero concurrent races across `map.depends` edges in parallel bars, and zero repo mutations on any non-`LANDED` path.
7. **`T6_DESTINATION_REACHABLE_AND_DEADLOCK_FREE`** (`EF LANDED & AG (!terminal -> EX any)`): Proves a concrete shortest witness trace reaches `LANDED` and no non-terminal state deadlocks.

### External Formal Verifier Exporters
- **TLA+ (`--tla <dir>`)**: Emits `<Flight>_FlightProof.tla` and `<Flight>_FlightProof.cfg` (`InvMapGrounded`, `InvBudget`, `InvNoUnverifiedLanding`, `InvDestinationCoverage`, `InvAirspaceSafety`, `InvDestinationReachable`, `Termination`) for independent TLC model checking.
- **SMT-LIB2 (`--smt <file.smt2>`)**: Emits a complete `(set-logic QF_LIA)` bounded model-checking query up to the exact proven termination diameter `K` (`unsat` proves safety + termination across all paths in Z3 / CVC5).

---

## 5. `flight-ir/v1` & `flight-proof/v1` Schemas

`compileToIr()` produces canonical JSON containing:
- `schemaVersion`: `"flight-ir/v1"`
- `name`: flight identifier
- `envelope`: unified monotonic envelope (`tension`, `measureLoc`, `budgetUsd`, `minVoteChannels`, `staleFreezeMs`, `locks` — including `restricted` and `preserve` map zone globs)
- `frame`: `{ intent, exclude, disprove }`
- `destination` *(optional)*: `{ name, mapName, reach, preserve, requireBeacons }`
- `map` *(optional)*: compiled map topology + `mapHash`
- `proof` *(when `destination` or `prove: true`)*: complete embedded `flight-proof/v1` certificate (`schemaVersion`, `flight`, `irHash` bound to the pre-proof IR hash, `mapName`, `mapHash`, `destination`, `status`, `bounds`, `theorems`, `witnessTrace`, `counterexamples`, optional `mapGrounding`, `proofHash`)
- `lanes`, `expansions`, `pulses`, `votes`, `bars`: normalized executable progression
- `irHash`: SHA-256 over canonical key-sorted JSON of all fields above

The Conductor (`runFlight`) re-verifies all static IR invariants (`validateCompiledIr`, including re-hashing embedded `ir.map`), grounds any active map against on-disk imports (`groundMapToRepo`), verifies any embedded `ir.proof` certificate (`verifyProofHash` + pre-proof `irHash`/`mapHash`/`destination` binding), and re-runs `proveFlight` before takeoff whenever `ir.destination` or `--require-proof` is active, preventing forged proof claims or poisoned map topologies in compiled IR JSON.

---

## 6. Conductor Runtime Host Semantics (`fbw run`)

1. **Isolation & Airlock (`sandbox.ts`):**
   - Each lane executes in its own detached `git worktree` branched from the current integration commit.
   - Subprocesses execute under a sanitized `env -i` allowlist (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, plus explicit `FBW_*` context variables) with hard timeouts.
2. **Lock Tamper Detection:**
   - All files matching `envelope.lock` are SHA-256 fingerprinted before a lane executes and verified afterward (catching modifications, deletions, or newly created files). Any tamper emits `LOCK_TAMPER` and aborts immediately.
3. **Tension Governor:**
   - Parallel bars execute through a concurrency semaphore bounded by `min(bar.window ?? lanes.length, envelope.tension)`.
4. **Freeze Bars:**
   - `freeze <lane>` commits contract changes onto the integration worktree before subsequent parallel bars fan out, so downstream lanes inherit the frozen types/interfaces.
5. **Multi-Rate Inner Loop (`under <pulse>`) & Flutter Breaker:**
   - Runs the fast pulse command after lane edits with optional `quarantine_flakes` retry.
   - Error outputs are normalized (stripping timestamps, PIDs, durations, temp paths) and SHA-256 hashed. Repeat hashes hitting `error_hash <= K` emit `FLUTTER_TRIP` and execute `reset`, `manual`, or `abort`.
6. **Area-Rule Shock Guard:**
   - Measures added + deleted + untracked lines after every lane run. Exceeding `envelope.measureLoc` emits `SHOCK_TRIP` and executes the bar's `on shock` action.
7. **Dissimilar Voting (`vote`) & Bounded Turnaround:**
   - Applies non-freeze lane commits onto a fresh candidate worktree and executes every channel in sequence (`det`, `mut`, `cold`).
   - On quorum failure, emits `VOTE_CLASH` and executes `back bar N max K` (clearing non-freeze candidates so the replayed bar regenerates cleanly), `manual`, or `abort`.
8. **Cadence Tail (`~soak >> land >> wake`):**
   - Performs explicit `~soak` rest (skippable via `--no-soak` or `dry-run`).
   - Lands lane commits **serially** onto the integration branch (ejecting cleanly on conflict with zero force-push), optional `--apply` fast-forwards the repo branch.
   - Emits a deterministic **Risk Packet** (`files`, `fileCount`, `totalLoc`, `blastTier`: `T0-docs` / `T1-internal-narrow` / `T2-internal-broad` / `T3-contract-security`).
   - Emits a **Wake Report** recording observed failure classes (and writes a regression ledger JSON when `--apply` and `distill:` are set).
9. **Flight Data Recorder & Trace:**
   - Appends every lifecycle event to `.fbw/runs/<runId>/flight-log.ndjson`.
   - `fbw trace <flight-log.ndjson>` renders a plain-text multi-track ASCII flight strip.

---

## 7. Control Tower, Closed-Loop VFR Go-Around & Multi-Airport Airspace (v2.0)

Version 2.0 extends single-flight Fly-by-Wire to **shared-repository multi-pilot coordination** (`fbw tower`, `fbw map-sync`, `fbw run --tower`) and **multi-repository federation** (`airspace.fbw`, `fbw airspace`):

### 7.1 Control Tower (`fbw tower`) & Closed-Loop Go-Around
- **Git-Native Atomic Store (`GitNativeTowerStore`):** Persists active clearances and NOTAMs under `<git-common-dir>/fbw-tower/state.json` (shared across all worktrees of the repo) using POSIX `O_EXCL` lockfiles with stale lock recovery, atomic rename swaps, an append-only `tower-log.ndjson`, and a Git blob ref mirror at `refs/fbw/tower`. Pluggable `TowerStore` interface supports custom backends.
- **Deterministic Zone Separation:** Given a flight's `owns` mapped onto `repo.map.fbw` zones (`zones` and transitive `upstreamZones`):
  - Disjoint and causally independent → **`CLEARED`** (parallel worktree execution).
  - Direct zone overlap → **`HOLD`** (`E_TOWER_HOLD`).
  - Causal upstream or downstream dependency overlap → **`HOLD_FOR_WAKE`** (`E_TOWER_HOLD`).
  - Expired TTL leases are pruned automatically and logged as `CLEARANCE_EXPIRED`.
- **Live VFR Traffic Classification & Autonomous Bounded `GO_AROUND`:** Inside the serialized Tower runway lock before `git merge --ff-only`, Conductor compares live `HEAD` against takeoff `baseSha` and classifies the diff against `repo.map.fbw`:
  - `CLEAR` (`HEAD === baseSha`): fast-forward lands atomically and posts a `LANDED` NOTAM.
  - `REBASE_OK` (diff touches strictly disjoint mapped zones and no locks): automatically rebases lane commits onto live `HEAD`, re-grounds `T0`, emits `GO_AROUND` (`disjoint_rebase`), and lands.
  - `GO_AROUND` (diff touches flight zones, transitive `upstreamZones`, uncharted files, or locks): posts a `VFR_TRAFFIC` NOTAM, rebases lane commits onto live `HEAD`, re-grounds `T0`, **re-executes every `vote` bar to restore fresh `T3` beacons**, emits `GO_AROUND` (`causal_reverify`), and lands only if all quorums pass. Exceeding `max_go_arounds` or hitting a conflict aborts cleanly (`!LANDED -> repo_unmutated`).
- **Loopback HTTP Tower (`fbw tower serve`):** Zero-dependency `node:http` server defaulting to `127.0.0.1`, enforcing optional timing-safe Bearer token auth (`--token` / `FBW_TOWER_TOKEN`) and 64 KB JSON body caps over `/status`, `/clearance`, `/release`, `/notam`, and `/log`.
- **Closed-Loop Map Sync (`fbw map-sync`):** Scans on-disk files and relative imports against `repo.map.fbw`, reporting undeclared edges (`add_depend`), unmapped code files (`map_file`), empty zones (`remove_empty_zone`), and unused declared dependencies (`remove_unused_depend`), also attached to `WakeReport.mapSync`.

### 7.2 Multi-Airport Airspace Grammar (`*.airspace.fbw`)

```ebnf
airspace_program ::= ( airspace_decl | mission_decl )* EOF

airspace_decl ::= "airspace" IDENT "{" airport_decl+ "}"
airport_decl  ::= "airport" IDENT
                  "repo" STRING
                  "map" STRING
                  ( "envelope" STRING )?
                  ( "depends" "[" airport_dep ( "," airport_dep )* "]" )?
airport_dep   ::= IDENT "via" STRING

mission_decl  ::= "mission" IDENT "over" IDENT "{" mission_item* "}"
mission_item  ::= "budget" "<=" BUDGET
                | "max_go_arounds" "<=" NUMBER
                | "slot_ttl" DURATION
                | leg_decl
                | schedule_decl

leg_decl      ::= "leg" IDENT "on" IDENT "{" leg_item* "}"
leg_item      ::= "flight" STRING
                | "airway" ( "expand_only" | "leaf" | "breaking_with_alternate" )
                | "compat_cmd" STRING
                | "publish_cmd" STRING
                | "artifact" STRING
                | "alternate" STRING
                | "after" ident_or_list
                | "budget" BUDGET

schedule_decl ::= "schedule" "auto_waves" ( "(" "mode" ":" "topological" ")" )?
                | "schedule" "{" ( "wave" NUMBER ":" ( IDENT ( "||" IDENT )* | "(" IDENT ( "||" IDENT )* ")" ) )+ "}"
```

### 7.3 En-Route Airspace Formal Theorems (`T7`–`T9`, `airspace-proof/v2`)
1. **`T7_BACKWARD_COMPAT_AIRWAY`** (`AG (PARTIAL_ABORT -> all_landed_nonleaf_airways_expand_only_or_compensated)`): Every non-leaf upstream leg with downstream mission dependents must declare either `airway expand_only` with `compat_cmd`, or a compensating `alternate` rollback flight so downstream failure never strands a breaking upstream contract.
2. **`T8_DEADLOCK_FREE_SLOTS`** (`AG (slot_order_acyclic & bounded_ttl & cost <= budget) & EF LANDED & AG (!terminal -> EX any)`): Global topological airport slot-booking order (`slotOrder`: upstream strictly before downstream) plus atomic EDCT all-or-nothing booking eliminates cross-tower circular wait; worst-case spend (including compensating rollback cost) stays within mission `budget`, with zero deadlocks.
3. **`T9_MIXED_TRAFFIC_CONTAINMENT`** (`AG (VFR_DISTURBANCE -> (GO_AROUND_REVERIFIED | CLEAN_ABORT))`): Every target airport binds a grounded map and adversarial VFR traffic at any wave triggers bounded `GO_AROUND` re-verification or clean abort—never a VFR-tainted `LANDED` state.
4. **External Solver Exports:** `fbw airspace prove --tla <dir> --smt <file.smt2>` emits `<Mission>_AirspaceProof.tla`/`.cfg` for **TLC** and exact-horizon `QF_LIA` `.smt2` for **Z3 / CVC5** (`unsat` proves `T7`–`T9` + budget + termination).

---

## 8. Repository Auto-Bootstrap (`fbw init`), Agent Presets, Zero-Dependency MCP Server (`fbw mcp`) & Plugins (v2.1)

Version 2.1 attaches Fly-by-Wire directly to existing repositories, multi-agent CLIs, and IDEs with zero runtime dependencies:

### 8.1 Repository Auto-Bootstrap & Tarjan SCC Condensation (`fbw init` / `git fly init`)
- Scans on-disk **JS/TS/JSX/TSX, Python (`.py`), Go (`.go` + `go.mod`), and Rust (`.rs`)** source files and resolves intra-repo imports (`extractAndResolveRepoImports`).
- Groups files into logical zones (`src_core`, `src_<dir>`, `tests`, `specs` for `tests/spec/**` marked `restricted`, `tooling`) while escaping reserved `.fbw` keywords (`z_<name>`).
- Applies **Tarjan strongly connected component (SCC) condensation** so even legacy repositories containing circular cross-folder imports synthesize a provably acyclic, strictly grounded `fbw/repo.map.fbw` (`undeclared=0`).
- Emits `fbw/repo.envelope.fbw`, a provable `fbw/starter-flight.fbw`, `.gitignore` (`.fbw/`), executable adapter runners (`fbw/adapters/run-lane.sh`, `fbw/adapters/cold-audit.sh`, `fbw/adapters/presets.json`), and optionally installs Git `pre-commit`/`pre-push` hooks (`--hooks`) and `.gitattributes` zone/lock annotations (`--gitattributes`) without overwriting existing files unless `--force` is passed.
- **Dissimilar Agent Presets:** Supports `agy` (default cold: `claude`), `claude` (default cold: `agy`), `grok` via `XAI_API_KEY` (default cold: `claude`), `codex` (default cold: `claude`), and `shell` (default cold: `shell`).

### 8.2 Zero-Dependency JSON-RPC 2.0 MCP Stdio Server (`fbw mcp` / `git fly mcp`)
- Speaks both newline-delimited JSON-RPC (NDJSON) and LSP-style `Content-Length:` framing over stdio with server identity `fly-by-wire-mcp` at version `FBW_VERSION` (`2.2.0`).
- Exposes **13 tools** with full operational parity to the CLI:
  - `fbw_init` — Auto-bootstrap a repository and generate grounded map + presets (+ optional Git hooks & `.gitattributes`).
  - `fbw_hooks_install` — Install, inspect, or uninstall Git-native `pre-commit` / `pre-push` hooks and `.gitattributes` sync.
  - `fbw_verify_commit` — Offline verification of `FBW-*` trailers, `refs/notes/fbw` proof notes, envelope locks, LOC cap, and `T0` map grounding.
  - `fbw_map_check` — Ground a `*.map.fbw` chart against live polyglot imports (`T0_MAP_GROUNDING`).
  - `fbw_map_sync` — Closed-loop chart drift advisor (unmapped files, undeclared edges, unused deps, empty zones).
  - `fbw_prove` — Exhaustive single-airport formal prover (`T0`–`T6`) + optional TLA+/SMT-LIB2 export.
  - `fbw_airspace_prove` — Exhaustive multi-airport En-Route prover (`T7`–`T9`) + optional TLA+/SMT-LIB2 export.
  - `fbw_airspace_run` — Compile, prove, and run a multi-airport `*.airspace.fbw` mission (safe `adapter: "dry-run"`, `applyToRepo: false` defaults).
  - `fbw_tower_status` — Inspect active Control Tower clearances, runway lock, and NOTAMs (local or `--remote` Git CAS).
  - `fbw_tower_notam` — Broadcast an operational NOTAM (`ADVISORY`, `VFR_TRAFFIC`, `FREEZE`, `LANDED`).
  - `fbw_tower_release` — Release an active Control Tower clearance by flight ID or clearance ID.
  - `fbw_run` — Compile, prove, and execute a single-airport flight via the Conductor (safe `adapter: "dry-run"`, `tower: true`, `applyToRepo: false` defaults).
  - `fbw_trace` — Render the ASCII timeline from an append-only `flight-log.ndjson` Flight Data Recorder log.

### 8.3 IDE Plugin Bundles & Envelope Lock Guard
- **Antigravity (`plugin/`):** Bundles strict-schema `plugin.json`, `assets/logo.svg`, `mcp_config.json` (`fly-by-wire-mcp`), `skills/fly-by-wire/SKILL.md`, plain-markdown `rules/AGENTS.md` (no YAML frontmatter), and a `PreToolUse` hook (`hooks.json` + `hooks/lock-guard.sh`).
- **Claude Code / Cursor / VS Code (`.claude-plugin/plugin.json`, `.mcp.json`):** Native plugin and MCP manifests pointing at `fly-by-wire-mcp`.
- **`PreToolUse` Envelope Lock Guard (`plugin/hooks/lock-guard.sh`):** Inspects incoming file edit/write tool payloads across multi-root `workspacePaths` and ancestor directories against `fbw/repo.envelope.fbw` using a quote-aware lock scanner; emits strict protojson `{"decision":"deny","reason":"..."}` when a target matches a `lock` glob and fails open `{}` otherwise.

---

## 9. Git-Native Standard Protocol (`git fly`, v2.2)

Version 2.2 blends Fly-by-Wire directly into Git's object database, ref namespace, commit trailers, notes, attributes, and hooks with zero external servers:

1. **Native Git Subcommand (`bin/git-fly.ts`):** Exposes `git-fly` on `PATH` so Git natively dispatches `git fly init|hooks|verify|prove|run|tower|airspace|trace|mcp` plus direct `git fly <flight.fbw>` / `git fly <mission.airspace.fbw>` execution shorthand.
2. **Polyglot `T0_MAP_GROUNDING` (`src/map.ts`):** Zero-dependency comment/string-safe import extractors for **JS/TS/JSX/TSX**, **Python** (relative `.`/`..` and repo-internal packages), **Go** (`go.mod` module prefix + single/grouped imports), and **Rust** (`mod`, `use crate::`, `use super::`, `use self::`, brace groups).
3. **Proof-Carrying Commits (`FBW-*` Trailers + `refs/notes/fbw`, `src/git-native.ts`):** Every commit landed by `runFlight` embeds RFC-822 trailers (`FBW-Flight`, `FBW-Lane`, `FBW-IR-Hash`, `FBW-Proof-Hash`, `FBW-Map-Hash`, `FBW-Theorems`, `FBW-Blast-Tier`) and attaches a structured `fbw-commit-proof/v1` JSON payload onto `refs/notes/fbw` (replicable via `git push origin refs/notes/fbw`). `git fly verify [rev-range]` re-verifies trailer↔note hashes, embedded `verifyProofHash()`, `laneOwns`, envelope locks (honoring `FBW-Override: lock` only with `--allow-override`), diff LOC, and live `T0` map grounding completely offline.
4. **Serverless Distributed Control Tower (`GitRemoteCasTowerStore`, `src/tower.ts`):** Stores each Tower state transition as an immutable orphan Git commit on `refs/fbw/tower` containing `tower-state.json` and synchronizes across independent clones via atomic Git remote Compare-And-Swap (`git push <remote> --force-with-lease=refs/fbw/tower:<expectedOid>`), enabling multi-machine ATC over plain GitHub/GitLab/SSH remotes with zero external infrastructure.
5. **Git Enforcement Hooks & `.gitattributes` (`git fly hooks`):** Installs marker-delimited `pre-commit` (blocks staged edits to `envelope.locks`, checks `T0` map grounding and staged LOC) and `pre-push` (checks `T0` map grounding, read-only local and remote Control Tower `FREEZE` NOTAMs, and commit/proof/lock integrity across every pushed commit parsed from Git `pre-push` stdin ref tuples, falling back to `@{u}..HEAD` or `HEAD`) hooks while preserving existing non-managed hooks, plus optional managed `.gitattributes` sync (`fbw-zone`, `fbw-tier`, `fbw-lock`).

---

## 10. CLI Reference (`git fly` / `fbw`)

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

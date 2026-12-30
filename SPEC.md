# Fly-by-Wire Progression Language (`*.fbw`) — Specification v2.5

**Audience:** Implementers, language tool authors, and repository operators using `git fly` (`@yneves/fbw`, alias `fbw`).

`*.fbw` is a Git-native declarative progression language for agentic software engineering. It separates **Score** (declarative airspace maps, safety envelopes, and flights) from **Conductor** (the isolated execution runtime), mirroring the split between GitHub Actions YAML and an Actions Runner.

| Component | Primary Command | Responsibility |
| :--- | :--- | :--- |
| **Airspace Map** (`*.map.fbw`) | `git fly map-check`, `git fly map-sync` | Maps files to zones, blast-radius tiers, causal `depends` edges, `restricted` zones, and verification `beacon`s; grounds against real JS/TS, Python, Go, and Rust imports. |
| **Preflight Compiler & Prover** (`*.fbw`) | `git fly check`, `git fly compile`, `git fly prove` | Enforces static safety laws, model-checks `T0`–`T6` over all agent outcomes, exports TLA+ and SMT-LIB2, and seals `flight-proof/v1` into `flight-ir/v1`. |
| **Conductor Runtime** | `git fly run`, `git fly <flight.fbw>`, `git fly trace` | Re-verifies proofs and live maps, runs lanes in detached `git worktree` + `env -i` sandboxes, guards locks/LOC/flutter, runs dissimilar votes, lands serially, and logs to NDJSON. |
| **Control Tower** | `git fly tower` | Coordinates concurrent flights via atomic `.git/fbw-tower` + `refs/fbw/tower` (local or remote CAS) and classifies unplanned VFR commits for bounded `GO_AROUND` recovery. |
| **Proof Commits & Git Hooks** | `git fly verify`, `git fly hooks`, `git fly init` | Stamps `FBW-*` trailers and `refs/notes/fbw` certificates, verifies commits offline, enforces `pre-commit`/`pre-push` guards + `.gitattributes`, and bootstraps repos via Tarjan SCC. |
| **Multi-Airport Federation** (`*.airspace.fbw`) | `git fly airspace` | Connects coupled repositories via versioned airways, proves `T7`–`T9`, books topological EDCT slots, and executes compensating rollbacks on failure. |

The syntax borrows **structure** from musical progression (barlines, parallel chords, multi-rate counterpoint, harmonic tension, rests, and bounded voltas) and **vocabulary** from aviation and systems engineering (`envelope`, `map`, `zone`, `beacon`, `destination`, `flight`, `frame`, `lane`, `lanes`, `pulse`, `vote`, `bar`, `freeze`, `under`, `on flutter`, `on shock`, `on clash`, `manual`, `abort`, `~soak`, `land`, `wake`).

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
A deterministic **Phase-1 Expander** runs before static Preflight checks:
- `over glob("<pattern>", max: N)` lists matching repository files in sorted order (skipping `.git`, `node_modules`, `dist`, `.fly`, `.fbw`, `.next`, and `coverage`), caps the result at `max`, and binds each path to `as <var>`.
- `over list["a.ts", "b.ts"]` binds an explicit ordered list.
- The expander materializes each generated lane as `<group>[0]`, `<group>[1]`, ... with concrete `owns` and `reads`, and records the expansion under `expansions` in the compiled IR.
- The Preflight Checker verifies the expanded flight with the **exact same** static laws as static scores.

### Modular Reuse & Automatic DAG Wave Synthesis
All reuse primitives expand **totally and deterministically in Phase 1** before `expandFlight`, `checkFlight`, `proveFlight` (`T0`–`T6`), Z3 SMT-LIB2, and TLA+ TLC. Because lowering happens before IR compilation, `flight-ir/v1` stays unchanged and the formal prover verifies every synthesized schedule identically:

- **`use` imports (`src/loader.ts`):** Share top-level `envelope`, `map`, `map_template`, `procedure`, `pulse`, and `vote` blocks via bare (`use "./lib/gates.fbw"`), aliased (`use "./lib/charts.fbw" as charts`), or selective (`use "./lib/gates.fbw" { pulse fast, vote standard_verify }`) imports. The loader **MUST** enforce repository-root `fs.realpathSync` containment (blocking `..`, absolute paths, non-`.fbw` files, and external symlinks with `E_LOCK_VIOLATION`), reject import cycles or depth `> 16` (`E_IMPORT_CYCLE`), deduplicate diamond imports, and preserve CLI `--envelope` / `--map` authority over imported blocks.
- **`map_template` & `map ... from ...` (`src/templates.ts`):** Parameterize reusable repository chart archetypes by zone path globs and instantiate them into concrete `MapAst` definitions (with optional extra `zone` / `beacon` overrides), then ground them with `git fly map-check --strict`.
- **Parameterized `procedure` & `sequence from ...` (`src/templates.ts`):** Define non-recursive, declarative flight patterns using auto-numbered `bar:` entries and symbolic `reset bar` / `back prev` handlers.
- **`waves auto_waves(...)` (`src/templates.ts`):** Synthesizes minimal-depth deterministic parallel bars from `map.zones[*].depends` using Kahn topological layering. The synthesizer breaks ties by lane declaration order, caps parallel bar `window <= min(|wave|, envelope.tension)`, optionally emits a single Wave-0 root as `freeze` under `mode: freeze_roots`, and **MUST** reject cyclic zone graphs (`E_MAP_CYCLE`) and uncharted lanes (`E_TEMPLATE_ERROR`).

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
| `E_PROOF_FAILED` | Airworthiness Proof | Exhaustive model checker (`git fly prove`) refuted one or more formal theorems (`T0`–`T6`) with a concrete counterexample trace. |
| `E_PROOF_STATE_LIMIT` | Bounded Verification | Finite-state exploration exceeded `maxStates` without concluding (`INCONCLUSIVE`; fail-closed). |
| `E_IMPORT_CYCLE` | Acyclic Module Imports | Recursive `use` import cycle or import chain depth exceeding `MAX_IMPORT_DEPTH` (`16`). |
| `E_TEMPLATE_ERROR` | Total Declarative Templates | Missing/unknown/empty `map_template` or `procedure` argument, wrong parameter type, ambiguous selective import, invalid `back prev` on bar 1, or uncharted lane in `auto_waves()`. |
| `E_TOWER_HOLD` | Gate Hold / EDCT Separation | Control Tower denied pre-takeoff zone clearance (`HOLD` on direct zone overlap or `HOLD_FOR_WAKE` on causal upstream/downstream conflict). |
| `E_TOWER_CONFLICT` | Atomic Tower / Wave Safety | Tower lock/state conflict, invalid flight ID, or explicit airspace wave scheduling multiple concurrent legs on the same airport. |
| `E_AIRSPACE_CYCLE` | Acyclic Multi-Airport DAG | `airspace` airport `depends` edges or `mission` leg `after` edges form a cycle or violate topological wave ordering. |
| `E_AIRWAY_BROKEN` | Versioned Airway Integrity | Empty airway `via` contract, failed `compat_cmd` / `publish_cmd`, or missing published `artifact`. |
| `E_AIRSPACE_PROOF_FAILED` | Multi-Airport Airworthiness | Exhaustive En-Route Airspace Prover (`git fly airspace prove`) refuted `T7`–`T9` with a concrete counterexample. |
| `E_GO_AROUND_EXHAUSTED` | Bounded VFR Recovery | Concurrent or VFR traffic on `main` exceeded `max_go_arounds`, aborting cleanly without mutating the repository (`T5`/`T9`). |

---

## 4. Map Grounding, Formal Proof (`flight-proof/v1`) & External Solver Exports

While semantic correctness of arbitrary software is undecidable, **flight airworthiness** over a finite `(map, envelope, destination, flight)` transition system is decidable and exhaustively verified by `git fly prove`:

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

## 6. Conductor Runtime Host Semantics (`git fly run`)

Before takeoff, the Conductor **MUST** re-verify compiled IR integrity (`validateCompiledIr`), ground any active map against live imports (`groundMapToRepo`), verify embedded proof hashes (`verifyProofHash`), and re-run `proveFlight` whenever `ir.destination` or `--require-proof` is active.

1. **Isolation & Airlock (`sandbox.ts`):**
   - The Conductor **MUST** execute each lane in its own detached `git worktree` branched from the current integration commit.
   - Subprocesses **MUST** execute under a sanitized `env -i` allowlist (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, plus explicit `FBW_*` context variables) with hard timeouts.
2. **Lock Tamper Detection:**
   - The Conductor **MUST** SHA-256 hash every file matching `envelope.lock` before and after a lane runs (catching modifications, deletions, and newly created files). If any locked file changes, the Conductor **MUST** emit `LOCK_TAMPER` and abort immediately.
3. **Tension Governor:**
   - Parallel bars **MUST** execute through a concurrency semaphore bounded by `min(bar.window ?? lanes.length, envelope.tension)`.
4. **Freeze Bars:**
   - `freeze <lane>` commits contract changes onto the integration worktree before subsequent parallel bars start, so downstream lanes inherit the frozen types and interfaces.
5. **Multi-Rate Inner Loop (`under <pulse>`) & Flutter Breaker:**
   - The Conductor runs the fast pulse command after lane edits, retrying once if `quarantine_flakes` is set.
   - The Conductor normalizes error output (stripping timestamps, PIDs, durations, and temp paths) and SHA-256 hashes it. When repeat hashes reach `error_hash <= K`, the Conductor **MUST** emit `FLUTTER_TRIP` and execute `reset`, `manual`, or `abort`.
6. **Area-Rule Shock Guard:**
   - The Conductor measures added, deleted, and untracked lines after every lane run. If total LOC exceeds `envelope.measureLoc`, the Conductor **MUST** emit `SHOCK_TRIP` and execute the bar's `on shock` action.
7. **Dissimilar Voting (`vote`) & Bounded Turnaround:**
   - The Conductor applies non-freeze lane commits onto a fresh candidate worktree and runs every channel in sequence (`det`, `mut`, `cold`).
   - If the quorum fails, the Conductor **MUST** emit `VOTE_CLASH` and execute `back bar N max K` (clearing non-freeze candidates so the replayed bar regenerates cleanly), `manual`, or `abort`.
8. **Cadence Tail (`~soak >> land >> wake`):**
   - The Conductor performs an explicit `~soak` rest (skippable via `--no-soak` or `dry-run`).
   - The Conductor lands lane commits **serially** onto the integration branch (ejecting cleanly on conflict with zero force-push); `--apply` fast-forwards the repository branch only if landing succeeds.
   - The Conductor emits a deterministic **Risk Packet** (`files`, `fileCount`, `totalLoc`, `blastTier`: `T0-none` / `T0-docs` / `T1-internal-narrow` / `T2-internal-broad` / `T3-contract-security`).
   - The Conductor emits a **Wake Report** recording observed failure classes and writes a regression ledger JSON when both `--apply` and `distill:` are set.
9. **Flight Data Recorder & Trace:**
   - The Conductor appends every lifecycle event to `.fly/runs/<runId>/flight-log.ndjson`.
   - `git fly trace <flight-log.ndjson>` renders a plain-text multi-track ASCII flight strip.

---

## 7. Control Tower, Closed-Loop VFR Go-Around & Multi-Airport Airspace

Fly-by-Wire scales beyond single flights to **shared-repository multi-pilot coordination** (`git fly tower`, `git fly map-sync`, `git fly run --tower`) and **multi-repository federation** (`airspace.fbw`, `git fly airspace`):

### 7.1 Control Tower (`git fly tower`) & Closed-Loop Go-Around
- **Git-Native Atomic Store (`GitNativeTowerStore`):** Stores active clearances and NOTAMs under `<git-common-dir>/fbw-tower/state.json` (shared across all worktrees) using POSIX `O_EXCL` lockfiles with stale-lock recovery, atomic rename swaps, an append-only `tower-log.ndjson`, and a Git ref mirror at `refs/fbw/tower`. A pluggable `TowerStore` interface supports custom backends.
- **Deterministic Zone Separation:** The Tower maps each flight's `owns` globs onto `repo.map.fbw` zones (`zones` and transitive `upstreamZones`):
  - If disjoint and causally independent, the Tower grants **`CLEARED`** (parallel worktree execution).
  - If zones overlap directly, the Tower **MUST** return **`HOLD`** (`E_TOWER_HOLD`).
  - If zones overlap transitively along `map.depends`, the Tower **MUST** return **`HOLD_FOR_WAKE`** (`E_TOWER_HOLD`).
  - The Tower prunes expired TTL leases automatically and logs `CLEARANCE_EXPIRED`.
- **Live VFR Traffic Classification & Autonomous Bounded `GO_AROUND`:** Inside the serialized Tower runway lock before `git merge --ff-only`, the Conductor compares live `HEAD` against takeoff `baseSha` and classifies the diff against `repo.map.fbw`:
  - **`CLEAR`** (`HEAD === baseSha`): fast-forwards atomically and posts a `LANDED` NOTAM.
  - **`REBASE_OK`** (diff touches only disjoint mapped zones and zero locks): rebases lane commits onto live `HEAD`, re-grounds `T0`, emits `GO_AROUND` (`disjoint_rebase`), and lands.
  - **`GO_AROUND`** (diff touches flight zones, transitive `upstreamZones`, uncharted files, or locks): posts a `VFR_TRAFFIC` NOTAM, rebases lane commits onto live `HEAD`, re-grounds `T0`, **re-executes every `vote` bar to restore fresh `T3` beacons**, emits `GO_AROUND` (`causal_reverify`), and lands only if all quorums pass. If retries exceed `max_go_arounds` or hit a conflict, the Conductor **MUST** abort cleanly (`!LANDED -> repo_unmutated`).
- **Loopback HTTP Tower (`git fly tower serve`):** Zero-dependency `node:http` server defaulting to `127.0.0.1`, enforcing optional timing-safe Bearer token auth (`--token` / `FBW_TOWER_TOKEN`) and 64 KB JSON body caps over `/status`, `/clearance`, `/release`, `/notam`, and `/log`.
- **Closed-Loop Map Sync (`git fly map-sync`):** Compares live files and imports against `repo.map.fbw`, reporting undeclared edges (`add_depend`), unmapped code files (`map_file`), empty zones (`remove_empty_zone`), and unused declared dependencies (`remove_unused_depend`), also attached to `WakeReport.mapSync`.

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
4. **External Solver Exports:** `git fly airspace prove --tla <dir> --smt <file.smt2>` emits `<Mission>_AirspaceProof.tla`/`.cfg` for **TLC** and exact-horizon `QF_LIA` `.smt2` for **Z3 / CVC5** (`unsat` proves `T7`–`T9` + budget + termination).

---

## 8. Git-Native Protocol (`git fly`) & Repository Auto-Bootstrap

**`git fly`** is the sole protocol surface. It integrates directly with Git's subcommand dispatch, object database, ref namespace, commit trailers, notes, attributes, and hooks — with zero IDE plugins, zero background daemons, and zero external servers:

### 8.1 Repository Auto-Bootstrap & Tarjan SCC Condensation (`git fly init`)
1. Scans on-disk **JS/TS/JSX/TSX, Python (`.py`), Go (`.go` + `go.mod`), and Rust (`.rs`)** source files and resolves intra-repo imports (`extractAndResolveRepoImports`).
2. Groups files into logical zones (`src_core`, `src_<dir>`, `tests`, `specs` for `tests/spec/**` marked `restricted`, `tooling`) and escapes reserved `.fbw` keywords as `z_<name>`.
3. Applies **Tarjan strongly connected component (SCC) condensation** so repositories with circular cross-folder imports produce an acyclic, strictly grounded `.fly/repo.map.fbw` (`undeclared=0`).
4. Writes `.fly/repo.envelope.fbw`, a provable `.fly/starter-flight.fbw`, `.gitignore` (`.fly/runs/`, `.fly/airspace-runs/`, `.fly/learnings/`), and executable adapter scripts (`.fly/adapters/run-lane.sh`, `.fly/adapters/cold-audit.sh`, `.fly/adapters/presets.json`). Optionally installs Git `pre-commit`/`pre-push` hooks (`--hooks`) and `.gitattributes` annotations (`--gitattributes`). Existing files are preserved unless `--force` is passed.
5. **Dissimilar Agent Presets:** Supports `agy` (default cold: `claude`), `claude` (default cold: `agy`), `grok` via `XAI_API_KEY` (default cold: `claude`), `codex` (default cold: `claude`), and `shell` (default cold: `shell`).

### 8.2 Native Git Plumbing & Protocol Primitives (`git fly`)
1. **Native Git Subcommand (`bin/git-fly.ts`):** Putting `git-fly` on `PATH` lets Git dispatch `git fly init|hooks|verify|map-check|map-sync|prove|check|compile|run|trace|tower|airspace` plus `git fly <flight.fbw>` / `git fly <mission.airspace.fbw>` shorthand (`fbw` remains a compatible alias).
2. **Polyglot `T0_MAP_GROUNDING` (`src/map.ts`):** Comment- and string-safe import extractors parse **JS/TS/JSX/TSX**, **Python** (relative `.`/`..` and repo-internal packages), **Go** (`go.mod` module prefix plus single and grouped imports), and **Rust** (`mod`, `use crate::`, `use super::`, `use self::`, and brace groups).
3. **Proof-Carrying Commits (`FBW-*` Trailers + `refs/notes/fbw`, `src/git-native.ts`):** Every commit landed by `runFlight` embeds RFC-822 trailers (`FBW-Flight`, `FBW-Lane`, `FBW-IR-Hash`, `FBW-Proof-Hash`, `FBW-Map-Hash`, `FBW-Theorems`, `FBW-Blast-Tier`) and attaches a `fbw-commit-proof/v1` JSON payload onto `refs/notes/fbw` (replicable via `git push origin refs/notes/fbw`). `git fly verify [rev-range]` verifies trailer-to-note hashes, embedded `verifyProofHash()`, `laneOwns`, envelope locks (honoring `FBW-Override: lock` only with `--allow-override`), diff LOC, and live `T0` map grounding completely offline.
4. **Serverless Distributed Control Tower (`GitRemoteCasTowerStore`, `src/tower.ts`):** Stores each Tower transition as an immutable orphan Git commit on `refs/fbw/tower` containing `tower-state.json` and synchronizes across clones via atomic Compare-And-Swap (`git push <remote> --force-with-lease=refs/fbw/tower:<expectedOid>`). This provides multi-machine ATC over plain GitHub, GitLab, or SSH remotes with zero external servers.
5. **Git Enforcement Hooks & `.gitattributes` (`git fly hooks`):** Installs marker-delimited hooks while preserving unmanaged user hook commands, plus optional managed `.gitattributes` rules (`fbw-zone`, `fbw-tier`, `fbw-lock`):
   - **`pre-commit`** blocks staged edits to `envelope.locks`, checks `T0` map grounding, and checks staged LOC excluding generated/lock/artifact files (advisory by default; `--strict-loc` or `FBW_STRICT_LOC=1` to hard-block).
   - **`pre-push`** checks `T0` map grounding, inspects local and remote Control Tower `FREEZE` NOTAMs read-only, and verifies every pushed commit parsed from Git `pre-push` stdin ref tuples (falling back to `@{u}..HEAD` or `HEAD`).
6. **Opt-In Signed Attestations & Gate Policies (`git fly attest`, `.fly/gates.json`, `ssh-sshsig/v1`):**
   - **Schema `fbw-gates/v1` (`.fly/gates.json`):** Declares optional `signers` (default `.fly/allowed_signers`), optional `map` (`.fly/repo.map.fbw`), optional `requireSigned`, and `gates: [{ id, cmd, paths?, zones?, downstream?, optional?, envTag? }]`. Gates without `paths`/`zones` always match; `paths` match changed files via glob; `zones` classify changed files against the map and expand `compiledMap.downstream` unless `downstream: false`.
   - **Clean-Worktree Execution & Signing (`ssh-sshsig/v1`):** `git fly attest` (and `tower/lane land --attest --sign`) checks out `commitSha` in an ephemeral detached `git worktree` (exporting `FBW_WORKTREE`, `FBW_COMMIT_SHA`, `FBW_TREE_SHA`), records each gate's `cmdSha256` and `exitCode`, signs canonical key-sorted JSON (excluding `signature`) via native `ssh-keygen -Y sign` with namespace `fbw-receipt-v1`, and stores the receipt on `refs/notes/fbw`.
   - **Fail-Closed Verification (`git fly verify --require-signed`):** Verifies `ssh-keygen -Y verify` against `.fly/allowed_signers`, `payload.signer === signature.principal`, `receipt.treeSha === commit^{tree}`, `verifyExitCode === 0`, and that every matching required gate in `.fly/gates.json` ran with matching `cmdSha256` and `exitCode === 0`.

---

## 9. CLI Reference (`git fly`, alias `fbw`)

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

---
trigger: always_on
description: "Risk-tiered git fly (@yneves/fbw) rules for multi-agent concurrency isolation, Control Tower clearance, worktree sandboxing, and proof-carrying Git landings."
---

# Global `git fly` Protocol

Use `git fly` (`@yneves/fbw`) across Git repositories so concurrent agents never collide on shared files or land unverified changes, while keeping read-only and non-Git tasks fast. Workspace-local `AGENTS.md` / `GEMINI.md` rules refine and take precedence over this global baseline.

## Risk-Tiered Activation

1. **Tier 0 — Read-Only or Non-Git (`0` overhead):**
   - For Q&A, code reading, reviews without edits, or directories where `git rev-parse --is-inside-work-tree` fails, skip `git fly` completely.

2. **Tier 1 — Narrow Single-Agent Edit (`<= 1` zone, `<= 300` LOC, zero locked/contract/security files):**
   - If `fbw/repo.map.fbw` exists or a Control Tower is active, check `git fly tower status --repo . --json` before editing. If a `FREEZE` NOTAM or conflicting active clearance covers your target zone, STOP and report it instead of racing.
   - Respect `fbw-lock` attributes and `envelope.lock` paths; never mutate locked files without explicit user approval.
   - Before committing or reporting done, run `git fly map-check <map.fbw> --repo . --strict` when a map exists, and let installed `pre-commit` / `pre-push` hooks validate your changes.

3. **Tier 2 — Multi-File, Parallel, Subagent/Swarm, or Contract/Security Changes:**
   - **Fail Closed if Missing:** Confirm `git fly --version` succeeds. If `git-fly` is not on `PATH`, stop and ask the user to install it (`./scripts/install-git-fly.sh` or `npm i -g @yneves/fbw`) rather than silently bypassing concurrency guards.
   - **Ground the Airspace:** If no `*.map.fbw` exists yet, offer or isolate on a dedicated branch to run `git fly init --repo . --hooks --gitattributes` (Tarjan SCC acyclic condensation). Never auto-commit generated `fbw/` scaffolding into third-party repositories without user consent.
   - **Prove Before Takeoff:** Run `git fly prove <flight.fbw> --envelope <env.fbw> --map <map.fbw> --repo . --strict-map` (`T0`–`T6`), or `git fly airspace prove <mission.airspace.fbw>` (`T7`–`T9`) for multi-repo work. Never launch mutating lanes on a `REFUTED` flight.
   - **Isolate & Coordinate:** Execute via `git fly <flight.fbw> --tower --strict-map --require-proof --apply --lease-ttl 900000` (add `--tower-remote origin` for multi-machine repos). When coordinating parallel subagents manually, assign strictly file-disjoint ownership, isolate edits in separate git worktrees, and hold active Tower clearance (`git fly tower status`).
   - **Verify Landing Offline:** Run `git fly verify HEAD --require-proof` (or `main..HEAD`) and confirm `0` undeclared `T0` cross-zone imports and clean Tower release before finishing.

## Hard Prohibitions

- **Never** bypass a `HOLD` or `HOLD_FOR_WAKE` Control Tower response, or forcibly release another active session's clearance without explicit user instruction.
- **Never** run `git commit --no-verify`, `git push --no-verify`, or `git push --force` on shared or protected branches to evade `git fly hooks`.
- **Never** mutate `fbw-lock` / `envelope.lock` paths silently; escalate lock changes to the user.
- **Never** leave stale worktrees or unbounded Tower leases behind; always bound leases with finite `--lease-ttl` so crashed sessions self-expire.

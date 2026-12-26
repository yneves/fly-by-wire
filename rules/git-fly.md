---
trigger: always_on
description: "Mandatory risk-tiered git fly (@yneves/fbw) protocol for Control Tower clearance, multi-session mutual exclusion, worktree isolation, and verified Git landings."
---

# Global `git fly` Protocol

In every Git repository, use `git fly` (`@yneves/fbw`) so concurrent sessions and subagents never collide on shared files or land unverified edits. Workspace-local `AGENTS.md` and `GEMINI.md` rules refine and take precedence over this baseline.

## Risk-Tiered Activation

| Tier | Scope | Mandatory Action |
| :--- | :--- | :--- |
| **Tier 0** | Read-only Q&A, code reading, reviews with zero edits, or non-Git folders (`git rev-parse --is-inside-work-tree` fails) | Skip `git fly` (`0` overhead). |
| **Tier 1** | Any single-agent edit (`<= 1` zone/folder, `<= 300` LOC, zero locked/contract/security files) — **even in repos without `fbw/`** | 1. Acquire Tower clearance **before** your first edit: `git fly tower clear <task-id> --zones <zone-or-dir> --lease-ttl 900000 --repo .` (uses `.git/fbw-tower/`, leaves working tree clean).<br>2. If exit `!= 0` (`HOLD` / `HOLD_FOR_WAKE` / `FREEZE`), **STOP** and report the blocking flight.<br>3. If `fbw/repo.map.fbw` exists, run `git fly map-check fbw/repo.map.fbw --repo . --strict` before finishing.<br>4. Always release on finish: `git fly tower release <task-id> --repo .`. |
| **Tier 2** | Multi-file edits, parallel agents/subagents/swarms, or contract/security changes | Follow the 5-step Tier 2 workflow below. |

## Tier 2 Workflow (Multi-File / Parallel / High-Risk)

1. **Verify binary (fail closed):** Run `git fly --version`. If missing from `PATH`, STOP and tell the user to run `./scripts/install-git-fly.sh --agy`.
2. **Acquire Control Tower clearance before editing:** Run `git fly tower clear <task-id> --zones <z1,z2> --lease-ttl 900000 --repo .` (works in every Git repo, mapped or unmapped). When spawning parallel subagents, every mutating subagent **MUST** hold a strictly file/zone-disjoint clearance (or run inside a proven `.fbw` flight) and isolate edits in separate git worktrees.
3. **Ground and prove when using `.fbw` flights:** If the repo has `fbw/repo.map.fbw`, run `git fly prove <flight.fbw> --envelope fbw/repo.envelope.fbw --map fbw/repo.map.fbw --repo . --strict-map` (`T0`–`T6`) before takeoff, and run via `git fly <flight.fbw> --tower --strict-map --require-proof --apply --lease-ttl 900000` (add `--tower-remote origin` for multi-machine repos). Never run `git fly init` and commit `fbw/` into third-party repos without user consent.
4. **Verify before reporting done:** Run `git fly map-check fbw/repo.map.fbw --repo . --strict` (if mapped), `git fly verify HEAD` (with `--require-proof` for flight-landed commits), and let installed Git hooks run.
5. **Release clearance:** Run `git fly tower release <task-id> --repo .` before ending your turn.

## Hard Prohibitions

- You **MUST NOT** edit files in a Git repo without holding an active `git fly tower clear` (or `git fly run --tower`) clearance — even when the repo has no `fbw/` directory yet.
- You **MUST NOT** bypass `HOLD` or `HOLD_FOR_WAKE`, or release another active session's clearance without explicit user instruction.
- You **MUST NOT** run `git commit --no-verify`, `git push --no-verify`, or `git push --force` on shared or protected branches to evade `git fly hooks`.
- You **MUST NOT** mutate `fbw-lock` or `envelope.lock` paths silently; escalate lock changes to the user.
- You **MUST NOT** omit `--lease-ttl` on Tower clearances (default `900000` ms) so crashed sessions self-expire.

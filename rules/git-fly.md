---
trigger: always_on
description: "Risk-tiered git fly (@yneves/fbw) rules for multi-agent concurrency isolation, Control Tower clearance, worktree sandboxing, and proof-carrying Git landings."
---

# Global `git fly` Protocol

Use `git fly` (`@yneves/fbw`) in Git repositories to prevent concurrent agents from colliding on shared files or landing unverified changes. Workspace-local `AGENTS.md` and `GEMINI.md` rules refine and take precedence over this global baseline.

## Risk-Tiered Activation

| Tier | Scope | Required Action |
| :--- | :--- | :--- |
| **Tier 0** | Read-only Q&A, code reading, reviews without edits, or non-Git directories (`git rev-parse --is-inside-work-tree` fails) | Skip `git fly` completely (`0` overhead). |
| **Tier 1** | Narrow single-agent edit (`<= 1` zone, `<= 300` LOC, zero locked, contract, or security files) | Check `git fly tower status --repo . --json` if a map or Tower is active; stop on `FREEZE` or overlapping clearance. Respect `fbw-lock` / `envelope.lock` paths. Run `git fly map-check <map.fbw> --repo . --strict` if a map exists, and let Git hooks run. |
| **Tier 2** | Multi-file edits, parallel agents/subagents/swarms, or contract/security changes | Follow the 5-step Tier 2 workflow below. |

## Tier 2 Workflow

1. **Verify the binary (fail closed):** Run `git fly --version`. If `git-fly` is missing from `PATH`, STOP and ask the user to install it (`./scripts/install-git-fly.sh` or `npm i -g @yneves/fbw`). Do not bypass concurrency guards.
2. **Ground the airspace:** If no `*.map.fbw` exists yet, ask the user or isolate on a dedicated branch to run `git fly init --repo . --hooks --gitattributes` (Tarjan SCC acyclic condensation). Never commit generated `fbw/` scaffolding into third-party repositories without user consent.
3. **Prove before takeoff:** Run `git fly prove <flight.fbw> --envelope <env.fbw> --map <map.fbw> --repo . --strict-map` (`T0`–`T6`), or `git fly airspace prove <mission.airspace.fbw>` (`T7`–`T9`) for multi-repo work. Never launch mutating lanes on a `REFUTED` flight.
4. **Isolate and coordinate:** Execute via `git fly <flight.fbw> --tower --strict-map --require-proof --apply --lease-ttl 900000` (add `--tower-remote origin` for multi-machine repos). When coordinating parallel subagents manually, assign strictly file-disjoint ownership, isolate edits in separate git worktrees, and hold active Control Tower clearance (`git fly tower status`).
5. **Verify landing offline:** Run `git fly verify HEAD --require-proof` (or `main..HEAD`) and confirm `0` undeclared `T0` imports and clean Tower release before reporting done.

## Hard Prohibitions

- You **MUST NOT** bypass a `HOLD` or `HOLD_FOR_WAKE` Control Tower decision, or forcibly release another active session's clearance without explicit user instruction.
- You **MUST NOT** run `git commit --no-verify`, `git push --no-verify`, or `git push --force` on shared or protected branches to evade `git fly hooks`.
- You **MUST NOT** mutate `fbw-lock` or `envelope.lock` paths silently; escalate lock changes to the user.
- You **MUST NOT** leave stale worktrees or unbounded Tower leases behind; always pass a finite `--lease-ttl` so crashed sessions self-expire.

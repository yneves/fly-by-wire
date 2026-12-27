---
trigger: always_on
description: "Mandatory risk-tiered git fly (@yneves/fbw) protocol for narrow Control Tower clearance, autonomous multi-session coordination, worktree isolation, and safe atomic Git landings."
---

# Global `git fly` Protocol

In every non-excluded Git repo, use `git fly` (`@yneves/fbw`) so concurrent sessions self-coordinate without colliding, starving peers, or leaking locks. Workspace-local `AGENTS.md`/`GEMINI.md` and `~/.config/git-fly/exclude` (`FBW_EXCLUDE_PATHS`) take precedence.

## Risk-Tiered Activation

| Tier | Scope | Mandatory Action |
| :--- | :--- | :--- |
| **Tier 0** | Excluded repos (`~/.config/git-fly/exclude`), read-only Q&A, zero-edit reviews, or non-Git dirs | Skip `git fly` (`0` overhead). |
| **Tier 1** | Single-agent edit (`<= 300` LOC, zero locked/contract/security files) — **even without `fbw/`** | 1. Claim **narrowest file/leaf paths**: `git fly tower clear <id> --zones <f1,f2> --lease-ttl 300000 --wait --wait-timeout 180000 --repo .`.<br>2. Renew while editing: `git fly tower renew <id> --zones <f1,f2> --lease-ttl 300000 --repo .`.<br>3. Release when edits finish or before subagents/builds: `git fly tower release <id> --repo .` (idempotent).<br>4. Land via `git fly tower land` or `git fly tower run` (below). |
| **Tier 2** | Multi-file edits, parallel subagents/swarms, or contract/security changes | Follow the 5-step workflow below. |

## Self-Coordinating Workflow (Zero Manual Lock Stalls)

1. **Verify binary (fail closed):** Run `git fly --version`. If missing, STOP and tell the user to run `./scripts/install-git-fly.sh --agy`.
2. **Claim narrow paths, never blanket folders:** Pass exact file paths or leaf dirs to `--zones` (e.g. `src/tower.ts,src/cli.ts`, NOT `src,docs,tests`). Sibling files run in parallel; ancestor/child paths serialize safely.
3. **Wait & yield fairly — never starve peers:** `tower clear` waits automatically (`--wait --wait-timeout 180000`). If `tower renew` reports `[WAITERS]`, release promptly. **Never hold a parent clearance while waiting on subagents or run renew loops**—release first, spawn mutating subagents in separate git worktrees, and let each manage its own narrow clearance. Escalate only on a `FREEZE` NOTAM or wait timeout.
4. **Isolate parallel work & prove `.fbw` flights:** Parallel mutating subagents **MUST** claim disjoint paths in separate git worktrees. For `.fbw` flights with `fbw/repo.map.fbw`, run `git fly prove <flight.fbw> --envelope fbw/repo.envelope.fbw --map fbw/repo.map.fbw --repo . --strict-map`, execute via `git fly <flight.fbw> --tower --strict-map --require-proof --apply --lease-ttl 300000`, and check `git fly verify HEAD`.
5. **Land atomically with `tower land` (or `tower run --replace`):** Never run `git add -A` in a dirty tree; use argv-safe landing (auto-releases on exit/error, auto-aborts rebase conflicts):
   `git fly tower land land-<id> --replace <id> --zones <f1,f2> --message "<msg>" --push --repo .`
   (Custom commands: `git fly tower run land-<id> --replace <id> --zones <f1,f2> --repo . -- <cmd...>`.)
   If `fbw/repo.map.fbw` exists, run `git fly map-check fbw/repo.map.fbw --repo . --strict` before landing.

## Hard Prohibitions

- Never edit files in a non-excluded Git repo without `git fly tower clear` / `tower run` / `tower land` (or `git fly run --tower`).
- Never claim blanket top-level dirs, hold clearances across subagents/builds, or run renew loops while waiters queue.
- Never release another active session's clearance without user instruction, or run `--no-verify` / `--force` push on protected branches.
- Never mutate `fbw-lock` or `envelope.lock` paths silently; escalate lock changes to the user.
- Never omit `--lease-ttl` (default `300000` ms) so crashed sessions self-expire cleanly.

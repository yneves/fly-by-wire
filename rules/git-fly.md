---
trigger: always_on
description: "Mandatory risk-tiered git fly (@yneves/fbw) protocol for narrow Control Tower clearance, autonomous multi-session coordination, worktree isolation, and auto-releasing Git landings."
---

# Global `git fly` Protocol

In every Git repo, use `git fly` (`@yneves/fbw`) so concurrent sessions self-coordinate without colliding, stalling on the user, or leaking locks. Workspace-local `AGENTS.md` and `GEMINI.md` rules refine and take precedence over this baseline.

## Risk-Tiered Activation

| Tier | Scope | Mandatory Action |
| :--- | :--- | :--- |
| **Tier 0** | Read-only Q&A, code reading, reviews with zero edits, or non-Git folders (`git rev-parse --is-inside-work-tree` fails) | Skip `git fly` (`0` overhead). |
| **Tier 1** | Single-agent edit (`<= 300` LOC, zero locked/contract/security files) — **even in repos without `fbw/`** | 1. Claim **narrowest file/leaf-dir paths only**: `git fly tower clear <id> --zones <file1,file2> --lease-ttl 300000 --wait --wait-timeout 180000 --repo .`.<br>2. Renew if still editing: `git fly tower renew <id> --lease-ttl 300000 --repo .`.<br>3. Release immediately when edits finish or before waiting on subagents/benchmarks: `git fly tower release <id> --repo .`.<br>4. Land selectively with `git fly tower run` (below). |
| **Tier 2** | Multi-file edits, parallel subagents/swarms, or contract/security changes | Follow the 5-step self-coordinating workflow below. |

## Self-Coordinating Workflow (Zero Manual Lock Stalls)

1. **Verify binary (fail closed):** Run `git fly --version`. If missing, STOP and tell the user to run `./scripts/install-git-fly.sh --agy`.
2. **Claim narrow paths, never blanket folders:** Pass exact file paths or leaf directories to `--zones` (e.g. `src/tower.ts,src/cli.ts`, NOT `src,docs,tests`). Disjoint sibling files run in parallel; ancestor/child paths serialize safely.
3. **Wait and hand off autonomously — never stall on transient `HOLD`:** Always pass `--wait --wait-timeout 180000` (atomic all-or-nothing wait, deadlock-free). Never hold a clearance while waiting on subagents or long read-only tests—release first and re-acquire narrowly when ready to write. Escalate to the user only on a `FREEZE` NOTAM or after `--wait` times out.
4. **Isolate parallel work & prove `.fbw` flights:** Parallel mutating subagents **MUST** claim disjoint paths in separate git worktrees. For `.fbw` flights with `fbw/repo.map.fbw`, run `git fly prove <flight.fbw> --envelope fbw/repo.envelope.fbw --map fbw/repo.map.fbw --repo . --strict-map`, execute via `git fly <flight.fbw> --tower --strict-map --require-proof --apply --lease-ttl 300000`, and check `git fly verify HEAD`.
5. **Land atomically with `tower run` (auto-releases on exit/error):** Never run `git add -A` in a shared dirty tree; stage only your files inside a short landing wrapper:
   `git fly tower run land-<id> --zones <file1,file2> --lease-ttl 180000 --wait-timeout 180000 --repo . -- sh -c 'git add -- <file1> <file2> && git commit -m "<msg>" && git pull --rebase --autostash && git push'`
   If `fbw/repo.map.fbw` exists, run `git fly map-check fbw/repo.map.fbw --repo . --strict` before landing.

## Hard Prohibitions

- Never edit files in a Git repo without holding `git fly tower clear` / `tower run` (or `git fly run --tower`).
- Never claim blanket top-level folders for narrow edits, or hold clearances while idle/waiting.
- Never release another active session's clearance without explicit user instruction, or run `git commit --no-verify` / `git push --no-verify` / `git push --force` on protected branches.
- Never mutate `fbw-lock` or `envelope.lock` paths silently; escalate lock changes to the user.
- Never omit `--lease-ttl` (default `300000` ms) so crashed sessions self-expire cleanly.

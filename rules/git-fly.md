---
trigger: always_on
description: "Mandatory risk-tiered git fly (@yneves/fbw) protocol for narrow clearances, worktree lanes, signed attestations, and atomic landings."
---

# Global `git fly` Protocol

In non-excluded Git repos, use `git fly` (`@yneves/fbw`) for coordination. Workspace `AGENTS.md`/`GEMINI.md` and `~/.config/git-fly/exclude` (`FBW_EXCLUDE_PATHS`) take precedence.

## Risk-Tiered Activation

| Tier | Scope | Mandatory Action |
| :--- | :--- | :--- |
| **Tier 0** | Excluded repos (`~/.config/git-fly/exclude`), read-only Q&A, zero-edit reviews, or non-Git dirs | Skip `git fly` (`0` overhead). |
| **Tier 1** | Single-agent edit (`<= 300` LOC, zero locked/contract/security files) — **even without `fbw/`** | 1. Claim narrow paths: `git fly tower clear <id> --zones <f1,f2> --lease-ttl 300000 --wait --wait-timeout 180000 --repo .` (or `lane open`).<br>2. Renew: `git fly tower renew <id> --zones <f1,f2> --lease-ttl 300000 --repo .`.<br>3. Release when done or before subagents/builds: `git fly tower release <id> --repo .`.<br>4. Land via `tower land` / `lane land` / `tower run`. |
| **Tier 2** | Multi-file edits, parallel subagents/swarms, or contract/security changes | Follow the 5-step workflow below. |

## Self-Coordinating Workflow

1. **Verify binary (fail closed):** Run `git fly --version`. If missing, STOP and tell the user to run `./scripts/install-git-fly.sh --agy`.
2. **Claim narrow paths:** Pass exact files or leaf dirs to `--zones` (e.g. `src/tower.ts,src/cli.ts`, NOT `src,docs`). Use `tower check <f1,f2>`, `tower fleet --root <dir>`, and `tower remote auto --global` (`--local` offline).
3. **Wait & yield fairly:** `tower clear` waits (`--wait --wait-timeout 180000`). If `tower renew` reports `[WAITERS]`, release promptly. **Never hold a clearance across subagents or run renew loops**—release first (or `tower handoff <id> --to <child>`), and isolate mutating subagents in `git fly lane open` worktrees. Escalate only on `FREEZE` NOTAM or wait timeout.
4. **Isolate parallel work & prove `.fbw` flights:** Parallel mutating subagents **MUST** claim disjoint paths in separate worktrees (`git fly lane open|land|clean`). For `.fbw` flights with `fbw/repo.map.fbw`, run `git fly prove <flight.fbw> --envelope fbw/repo.envelope.fbw --map fbw/repo.map.fbw --repo . --strict-map`, execute via `git fly <flight.fbw> --tower --strict-map --require-proof --apply --lease-ttl 300000`, and check `git fly verify HEAD`.
5. **Land atomically & attest (`.fbw/gates.json`):** Never `git add -A` in a dirty tree; use argv-safe landing (auto-releases, aborts rebase conflicts). Whenever `.fbw/gates.json` exists, **always pass `--attest --sign`** (or `--attest` if `.fbw/allowed_signers` is absent) to run clean-worktree gates and sync `refs/notes/fbw`:
   `git fly tower land land-<id> --replace <id> --zones <f1,f2> --message "<msg>" --attest --sign --push --repo .`
   (Custom: `git fly tower run ... -- <cmd...>`; standalone: `git fly attest HEAD --sign --push-notes`.) In repos with `.fbw/gates.json` + `.fbw/allowed_signers`, prefer zero-build CI (`git fly verify HEAD --fetch-notes --require-signed`) over duplicating local build/test pipelines in CI. Run `git fly map-check fbw/repo.map.fbw --repo . --strict` if `fbw/repo.map.fbw` exists.

## Hard Prohibitions

- Never edit non-excluded Git repos without `tower clear` / `lane open` / `tower run` / `tower land` (or `git fly run --tower`).
- Never claim blanket top-level dirs, hold clearances across subagents/builds, or run renew loops while waiters queue.
- Never release another active session's clearance without user instruction, or run `--no-verify` / `--force` push on protected branches.
- Never silently omit `--attest --sign` when `.fbw/gates.json` requires it, or mutate `fbw-lock`, `envelope.lock`, `.fbw/gates.json`, or `.fbw/allowed_signers`; escalate lock/policy/signer changes to the user.
- Never omit `--lease-ttl` (default `300000` ms) so crashed sessions self-expire cleanly.

# Fly-by-Wire Repository Guardrails

When working inside a repository that contains `fbw/repo.map.fbw` or `fbw/repo.envelope.fbw`:

1. **Respect Envelope Locks:** Never edit files matched by `lock "..."` in `fbw/repo.envelope.fbw` (such as `tests/spec/**`) or zones marked `restricted` in `fbw/repo.map.fbw` unless the user explicitly asks to update locked specifications.
2. **Preserve Grounded Architecture (`T0`):** Do not introduce undeclared cross-zone relative imports. After adding, moving, or refactoring files across zones, run `fbw_map_check` or `fbw_map_sync` (or `fbw map-check --strict`) and update `fbw/repo.map.fbw` intentionally if the architecture changed.
3. **Prove Before Takeoff (`T0`–`T9`):** Before running any multi-lane `*.fbw` flight or `*.airspace.fbw` mission, run `fbw_prove` or `fbw_airspace_prove` and confirm `status === "PROVEN"`.
4. **Coordinate Shared Repos via Control Tower:** Use `fbw_tower_status` before starting concurrent work on shared zones, and keep `tower: true` enabled on `fbw_run` so unplanned VFR commits trigger bounded autonomous `GO_AROUND` re-verification instead of clobbering `main`.

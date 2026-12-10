# Changelog

## 1.0.0 — 2026-12-11

Initial release.

- Deterministic seeded exploration of declarative (JSON) and JS-function
  models: state, weighted guarded actions, typed argument generators,
  invariants checked after every step.
- Safe expression language for guards/effects/invariants (no eval):
  arithmetic, logic, `.length`, indexing, `len/abs/min/max/includes`.
- Coverage reporting: distinct states, distinct transitions, per-action
  counts, uncovered actions; validation with dead-action probing.
- Implementation comparison (`--sut`): observed state checked against the
  model after every step, including actions the model guard rejects.
- Failure shrinking by delta debugging + in-range argument simplification,
  alternating to a fixpoint; JSON traces with exact replay.
- CLI (`demo/validate/explore/run/shrink/replay/init/serve`), MCP stdio
  server (4 tools), local web studio. Zero dependencies, 22 tests.

# MB-7 — agent skill

Use MB-7 when a system has stateful rules (accounts, carts, queues, workflows,
game state, protocol state machines) and you want to verify them beyond
hand-written examples, or when a bug report involves a sequence of operations.

## Workflow

1. **Model the rules, not the code.** Write a JSON model: `initial` state,
   `actions` (name, weight, `when` guard, typed `args`, `effects`), and
   `invariants` — the properties that must always hold. Invariants are the
   spec; a model without them only catches crashes.
2. **Validate**: `node src/cli.js validate model.json` — also probes for
   actions that never fire (guard too strict).
3. **Explore**: `node src/cli.js explore model.json --seed 1 --runs 100 --steps 200`.
   Same seed = same result, always. Report coverage (`distinctStates`,
   `distinctTransitions`, uncovered actions), not just pass/fail.
4. **Shrink failures** before reporting them:
   `node src/cli.js shrink model.json --out trace.json`, then
   `node src/cli.js replay model.json trace.json` to confirm. Never paste a
   200-step raw failure when a 3-step repro exists.
5. **Compare a real implementation** with `--sut impl.js` where the module
   exports `createSut()` → `{ reset(), apply(name, args), observe() }`.
   Guard-rejected actions are attempted on purpose: the implementation must
   reject them without changing observed state.

## Via MCP

`node src/mcp.js` (stdio): `mb7_validate`, `mb7_explore`, `mb7_shrink`,
`mb7_demo`. Pass the model as a JSON object.

## Rules

- A green explore is evidence, not proof — say how many runs/steps/states.
- If model and implementation agree but both could be wrong, say so; check
  invariants against the user's stated rules, not the code's behaviour.
- Keep shrunk traces (`trace.json`) as regression tests: replay must pass
  after the fix.
- Expression language is small and safe (no eval): arithmetic, comparisons,
  `&&`/`||`/`!`, `.length`, indexing, `len/abs/min/max/includes`.

# MB-7 — deterministic model-based testing

Describe a system as a small **model** — state, actions, invariants — and MB-7
generates seeded, reproducible action sequences, checks every invariant after
every step, optionally compares a real implementation against the model, and
shrinks any failure down to a minimal, replayable trace.

Hand-written tests check the paths you thought of. A model checks the paths
you didn't: freeze → withdraw → newDay → withdraw is exactly the kind of
sequence nobody writes by hand, and exactly where state bugs live.

Zero dependencies. Node ≥ 18. Same seed, same result, on every machine.

Inspired by [anomalyco/tear](https://github.com/anomalyco/tear) (deterministic
simulation and model-based testing). MB-7 is an original implementation.

## Quick start

```sh
node src/cli.js demo        # explore the built-in bank model — it has a bug
node src/cli.js shrink examples/bank.model.json --out trace.json
node src/cli.js replay examples/bank.model.json trace.json
node src/cli.js serve       # web studio at http://localhost:4187
```

`demo` explores a bank account whose `withdraw` action forgot two guards.
MB-7 finds both violations, and `shrink` reduces a 48-step failure to:

```
✗ daily-limit: 48 steps -> 7 steps (175 shrink checks)
  1. deposit(amount=1)
  2. deposit(amount=69)
  3. withdraw(amount=16)
  4. withdraw(amount=42)
  5. deposit(amount=131)
  6. withdraw(amount=132)
  7. withdraw(amount=111)
final state: {"balance":0,"frozen":false,"withdrawnToday":301}
```

`examples/bank-fixed.model.json` adds the missing guards and passes.
`examples/cart.model.json` is a second, correct model.

## Writing a model

Models are JSON (declarative) or JS modules. A JSON model:

```json
{
  "name": "bank-account",
  "initial": { "balance": 100, "frozen": false },
  "actions": [
    { "name": "deposit", "weight": 3,
      "args": { "amount": { "type": "int", "min": 1, "max": 200 } },
      "effects": [{ "add": "balance", "by": "amount" }] },
    { "name": "withdraw", "weight": 3, "when": "!frozen && balance >= amount",
      "args": { "amount": { "type": "int", "min": 1, "max": 150 } },
      "effects": [{ "add": "balance", "by": "-amount" }] },
    { "name": "freeze", "effects": [{ "set": "frozen", "to": "true" }] }
  ],
  "invariants": [
    { "name": "balance-never-negative", "expr": "balance >= 0" }
  ]
}
```

- **Actions** have a `weight` (relative frequency), an optional `when` guard,
  typed `args` generators (`int`, `float`, `bool`, `choice`), and `effects`:
  `set`, `add`, `push`, `pop`, `remove`, `toggle` — or an object shorthand
  `{ "total": "len(items) * 10" }`.
- **Expressions** (guards, effects, invariants) are a small safe language —
  no `eval`. Arithmetic, comparisons, `&&`/`||`/`!`, `.length`, indexing,
  and `len/abs/min/max/includes`. Variables are state fields plus action args.
- **JS models** can use functions instead: `init()`, per-action
  `when(state, args)`, `gen(rng, state)`, `run(state, args)`, and invariant
  `check(state)` returning `true`, `false`, or an error message string.

## Testing a real implementation

Point `--sut` at a module exporting `createSut()` returning
`{ reset(), apply(name, args), observe() }`. After every step, each key of
`observe()` is compared with the model state. Actions the model guard
**rejects are still attempted** against the implementation — a correct
implementation rejects them too; a buggy one changes state and gets caught:

```sh
node src/cli.js explore examples/bank-fixed.model.json --sut examples/bank-impl.js
# ✗ sut-mismatch at step 4: withdraw should have been rejected but
#   implementation changed balance to 69 (model balance=100)
node src/cli.js shrink examples/bank-fixed.model.json --sut examples/bank-impl.js
# ✗ sut-mismatch: 4 steps -> 2 steps
#   1. freeze
#   2. withdraw(amount=1)
```

`examples/bank-impl.js` is a deliberately buggy implementation (it forgets
the freeze check) so you can watch the comparison work.

## CLI

```
mb7 demo [--seed N] [--runs N] [--steps N]     explore the built-in bank model
mb7 validate <model.json|.js>                  check model + probe dead actions
mb7 explore <model> [--seed N] [--runs N] [--steps N] [--sut impl.js] [--json]
mb7 run <model> [--seed N] [--steps N] [--sut impl.js] [--json]
mb7 shrink <model> [--seed N] [--runs N] [--steps N] [--sut impl.js] [--out trace.json]
mb7 replay <model> <trace.json> [--sut impl.js]
mb7 init [file]                                write a starter model
mb7 serve [--port 4187]                        local web studio
```

Exit code is `1` when a failure is found, so `explore` drops straight into CI:
a green run means thousands of seeded sequences held every invariant, and a
red run prints a shrunk, replayable reproduction.

## Library

```js
const MB7 = require('mb-7');            // or require('./src/mb7')

const report = MB7.explore(model, { seed: 1, runs: 100, steps: 200 });
report.ok;                  // false if any invariant broke
report.distinctStates;      // coverage: states and transitions visited
report.actionCounts;        // per-action fire counts
report.uncoveredActions;    // actions that never fired

const minimal = MB7.shrink(model, report.failures[0].sequence);
MB7.runSequence(model, minimal.sequence);   // replay it exactly
```

Also exported: `validateModel`, `generateSequence`, `compileModel`,
`createRng`, `makeTrace`, `formatSequence`, `DEMO_MODEL`.

## MCP server

For AI agents: `node src/mcp.js` speaks MCP over stdio with four tools —
`mb7_validate`, `mb7_explore`, `mb7_shrink`, `mb7_demo`. Models are passed as
JSON objects. See `SKILL.md` for agent guidance.

## How shrinking works

Delta debugging: remove chunks of the failing sequence (largest first), then
simplify arguments toward boring values inside their declared ranges
(`amount=132` → `1`), alternating until neither helps. The result still fails
with the same invariant, and removing any single remaining step makes it pass.

## Honest limits

- MB-7 checks your **model**, not reality. If the model and the implementation
  share the same wrong assumption, both pass. The invariants are the spec —
  write the ones you actually care about.
- Exploration is seeded random search, not exhaustive proof. More runs and
  steps find more; `distinctStates`/`distinctTransitions` tell you how much
  of the space you actually touched.
- Guards define rejection. With `--sut`, a guard-blocked action is attempted
  and must leave the observed state unchanged — if your implementation
  legitimately queues or partially applies rejected actions, model that in
  `observe()` or expect mismatches.
- State must be JSON-shaped (numbers, strings, booleans, arrays, plain
  objects) for traces and coverage hashing to work.
- The expression language is deliberately small: no assignment, no loops,
  no arbitrary calls. Anything richer belongs in a JS model.

## Tests

```sh
node --test   # 22 tests: RNG, expressions, guards, coverage, shrinking,
              # SUT comparison (buggy and correct), MCP, examples
```

## License

MIT

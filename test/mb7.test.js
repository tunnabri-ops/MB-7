'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const MB7 = require('../src/mb7');
const { handle } = require('../src/mcp');

const counter = {
  name: 'counter', initial: { n: 0 },
  actions: [
    { name: 'inc', weight: 2, args: { by: { type: 'int', min: 1, max: 5 } }, effects: [{ add: 'n', by: 'by' }] },
    { name: 'dec', when: 'n > 0', effects: [{ add: 'n', by: '-1' }] },
    { name: 'reset', weight: 1, effects: [{ set: 'n', to: '0' }] },
  ],
  invariants: [{ name: 'non-negative', expr: 'n >= 0' }],
};

test('rng is deterministic per seed and differs across seeds', () => {
  const a = MB7.createRng(42), b = MB7.createRng(42), c = MB7.createRng(43);
  const seqA = [a.next(), a.next(), a.int(1, 100)];
  assert.deepStrictEqual(seqA, [b.next(), b.next(), b.int(1, 100)]);
  assert.notStrictEqual(seqA[0], c.next());
  assert.strictEqual(MB7.hashSeed('hello'), MB7.hashSeed('hello'));
});

test('expression language: arithmetic, logic, length, index, functions', () => {
  const env = { balance: 50, items: [10, 20], frozen: false, amount: 30 };
  assert.strictEqual(MB7.compileExpr('balance >= amount && !frozen')(env), true);
  assert.strictEqual(MB7.compileExpr('items.length + len(items)')(env), 4);
  assert.strictEqual(MB7.compileExpr('items[items.length - 1] * 2 + 1')(env), 41);
  assert.strictEqual(MB7.compileExpr('max(balance, amount) - min(1, 2)')(env), 49);
  assert.strictEqual(MB7.compileExpr('includes(items, 20)')(env), true);
  assert.strictEqual(MB7.compileExpr('(1 + 2) * 3 == 9')(env), true);
  assert.deepStrictEqual(MB7.compileExpr('[]')(env), []);
});

test('expression language rejects unknown vars and functions (no eval)', () => {
  assert.throws(() => MB7.compileExpr('process.exit()'), /unknown function|trailing/);
  assert.strictEqual(MB7.compileExpr('-items[items.length - 1]')({ items: [10, 20] }), -20);
  assert.throws(() => MB7.compileExpr('nope > 1')({}), /unknown variable/);
  assert.throws(() => MB7.compileExpr('1 +'), /unexpected/);
});

test('validateModel accepts a good model and flags broken ones', () => {
  assert.strictEqual(MB7.validateModel(counter).ok, true);
  const bad = MB7.validateModel({ name: 'x', initial: {}, actions: [{ name: 'a' }, { name: 'a', effects: [] }], invariants: [{ name: 'i', expr: '1 +' }] });
  assert.strictEqual(bad.ok, false);
  assert.ok(bad.errors.length >= 2);
  assert.ok(MB7.validateModel({ name: 'y', initial: {}, actions: [{ name: 'a', effects: [] }] }).warnings.some((w) => w.includes('no invariants')));
});

test('validateModel probe warns about actions that never fire', () => {
  const m = { ...counter, actions: [...counter.actions, { name: 'never', when: 'n > 1000000', effects: [{ set: 'n', to: '0' }] }] };
  const v = MB7.validateModel(m, { probe: true });
  assert.ok(v.warnings.some((w) => w.includes('"never"')));
});

test('generateSequence is reproducible and respects guards', () => {
  const s1 = MB7.generateSequence(counter, { seed: 7, steps: 60 });
  const s2 = MB7.generateSequence(counter, { seed: 7, steps: 60 });
  assert.deepStrictEqual(s1, s2);
  assert.strictEqual(s1.length, 60);
  const r = MB7.runSequence(counter, s1);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.trace.filter((t) => t.skipped).length, 0);
});

test('runSequence checks invariants and reports the exact step', () => {
  const r = MB7.runSequence(MB7.DEMO_MODEL, [{ action: 'withdraw', args: { amount: 150 } }]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.failure.invariant, 'balance-never-negative');
  assert.strictEqual(r.failure.step, 0);
  assert.strictEqual(r.finalState.balance, -50);
});

test('runSequence skips guard-blocked actions instead of failing', () => {
  const r = MB7.runSequence(counter, [{ action: 'dec', args: {} }, { action: 'inc', args: { by: 3 } }]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.trace[0].skipped, true);
  assert.strictEqual(r.finalState.n, 3);
});

test('explore finds the demo bank bug with coverage stats', () => {
  const r = MB7.explore(MB7.DEMO_MODEL, { seed: 1, runs: 50, steps: 100 });
  assert.strictEqual(r.ok, false);
  assert.ok(r.failures.length >= 1);
  assert.ok(r.distinctStates > 100);
  assert.ok(r.distinctTransitions > 100);
  assert.deepStrictEqual(r.uncoveredActions, []);
  assert.ok(r.actionCounts.deposit > 0);
});

test('explore is fully deterministic for a fixed seed', () => {
  const a = MB7.explore(counter, { seed: 'abc', runs: 10, steps: 40 });
  const b = MB7.explore(counter, { seed: 'abc', runs: 10, steps: 40 });
  assert.strictEqual(a.totalSteps, b.totalSteps);
  assert.deepStrictEqual(a.actionCounts, b.actionCounts);
  assert.strictEqual(a.ok, true);
});

test('the fixed bank model passes exploration', () => {
  const fixed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'examples', 'bank-fixed.model.json'), 'utf8'));
  const r = MB7.explore(fixed, { seed: 3, runs: 100, steps: 150 });
  assert.strictEqual(r.ok, true, JSON.stringify(r.failures.map((f) => f.failure)));
});

test('cart example model passes and covers every action', () => {
  const cart = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'examples', 'cart.model.json'), 'utf8'));
  const r = MB7.explore(cart, { seed: 5, runs: 60, steps: 80 });
  assert.strictEqual(r.ok, true, JSON.stringify(r.failures.map((f) => f.failure)));
  assert.deepStrictEqual(r.uncoveredActions, []);
});

test('shrink reduces a long failing sequence to a minimal repro', () => {
  const r = MB7.explore(MB7.DEMO_MODEL, { seed: 1, runs: 50, steps: 100 });
  const longest = r.failures.slice().sort((a, b) => b.sequence.length - a.sequence.length)[0];
  const s = MB7.shrink(MB7.DEMO_MODEL, longest.sequence);
  assert.strictEqual(s.shrunk, true);
  assert.ok(s.sequence.length < longest.sequence.length, `${s.sequence.length} !< ${longest.sequence.length}`);
  assert.ok(s.sequence.length <= 8);
  const replay = MB7.runSequence(MB7.DEMO_MODEL, s.sequence);
  assert.strictEqual(replay.ok, false);
  assert.strictEqual(replay.failure.invariant, s.target);
  // minimal: removing any single step makes it pass (or fail differently)
  for (let i = 0; i < s.sequence.length; i++) {
    const trial = s.sequence.slice(0, i).concat(s.sequence.slice(i + 1));
    const t = MB7.runSequence(MB7.DEMO_MODEL, trial);
    assert.ok(t.ok || t.failure.invariant !== s.target, `step ${i} was removable`);
  }
});

test('shrink on a passing sequence is a no-op', () => {
  const s = MB7.shrink(counter, [{ action: 'inc', args: { by: 2 } }]);
  assert.strictEqual(s.ok, true);
  assert.strictEqual(s.shrunk, false);
});

test('SUT comparison catches an implementation that ignores the freeze flag', () => {
  const fixed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'examples', 'bank-fixed.model.json'), 'utf8'));
  const { createSut } = require('../examples/bank-impl');
  const r = MB7.explore(fixed, { seed: 1, runs: 50, steps: 100, sutFactory: createSut });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.failures[0].failure.invariant, 'sut-mismatch');
  const s = MB7.shrink(fixed, r.failures[0].sequence, { sutFactory: createSut });
  assert.ok(s.sequence.length <= 4, JSON.stringify(s.sequence));
  assert.strictEqual(s.sequence[0].action, 'freeze');
});

test('a correct SUT passes model comparison', () => {
  const sut = () => {
    let n = 0;
    return { reset() { n = 0; }, apply(name, args) { if (name === 'inc') n += args.by; else if (name === 'dec') { if (n > 0) n -= 1; } else if (name === 'reset') n = 0; }, observe() { return { n }; } };
  };
  const r = MB7.explore(counter, { seed: 9, runs: 30, steps: 60, sutFactory: sut });
  assert.strictEqual(r.ok, true);
});

test('JS-function models work alongside declarative ones', () => {
  const model = {
    name: 'queue', init: () => ({ items: [] }),
    actions: {
      push: { weight: 3, gen: (rng) => ({ v: rng.int(0, 9) }), run: (s, a) => { s.items.push(a.v); } },
      pop: { when: (s) => s.items.length > 0, run: (s) => { s.items.shift(); } },
    },
    invariants: [{ name: 'bounded', check: (s) => s.items.length <= 3 || 'queue grew past 3' }],
  };
  const r = MB7.explore(model, { seed: 2, runs: 30, steps: 50 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.failures[0].failure.message, 'queue grew past 3');
});

test('arg generators cover int, bool, choice and float', () => {
  const model = {
    name: 'args', initial: { seen: 0 },
    actions: [{ name: 'go', args: { i: { type: 'int', min: 2, max: 4 }, b: { type: 'bool' }, c: { choice: ['x', 'y'] }, f: { type: 'float', min: 0, max: 1 } },
      effects: [{ add: 'seen', by: '1' }] }],
    invariants: [{ name: 'ok', expr: 'seen >= 0' }],
  };
  const seq = MB7.generateSequence(model, { seed: 11, steps: 40 });
  for (const s of seq) {
    assert.ok(s.args.i >= 2 && s.args.i <= 4);
    assert.strictEqual(typeof s.args.b, 'boolean');
    assert.ok(['x', 'y'].includes(s.args.c));
    assert.ok(s.args.f >= 0 && s.args.f <= 1);
  }
});

test('effects: push, pop, toggle, remove, object shorthand', () => {
  const model = {
    name: 'fx', initial: { list: [1, 2], on: false, total: 0 },
    actions: [
      { name: 'add', effects: [{ push: 'list', value: '3' }, { toggle: 'on' }] },
      { name: 'drop', effects: [{ remove: 'list', value: '2' }] },
      { name: 'sum', effects: { total: 'len(list) * 10' } },
    ],
    invariants: [],
  };
  const r = MB7.runSequence(model, [{ action: 'add', args: {} }, { action: 'drop', args: {} }, { action: 'sum', args: {} }]);
  assert.deepStrictEqual(r.finalState, { list: [1, 3], on: true, total: 20 });
});

test('dead-end models stop generation instead of looping', () => {
  const model = { name: 'once', initial: { done: false },
    actions: [{ name: 'finish', when: '!done', effects: [{ set: 'done', to: 'true' }] }], invariants: [] };
  const seq = MB7.generateSequence(model, { seed: 1, steps: 50 });
  assert.strictEqual(seq.length, 1);
});

test('trace + formatSequence round-trip a failure', () => {
  const r = MB7.runSequence(MB7.DEMO_MODEL, [{ action: 'withdraw', args: { amount: 150 } }], { seed: 4 });
  const trace = MB7.makeTrace(null, r, 4);
  assert.strictEqual(trace.tool, 'MB-7');
  assert.strictEqual(trace.failure.invariant, 'balance-never-negative');
  assert.match(MB7.formatSequence(trace.sequence), /withdraw\(amount=150\)/);
  const replay = MB7.runSequence(MB7.DEMO_MODEL, trace.sequence);
  assert.strictEqual(replay.ok, false);
});

test('MCP server lists tools and explores via JSON-RPC', () => {
  const list = handle({ id: 1, method: 'tools/list' });
  assert.deepStrictEqual(list.result.tools.map((t) => t.name), ['mb7_validate', 'mb7_explore', 'mb7_shrink', 'mb7_demo']);
  const call = handle({ id: 2, method: 'tools/call', params: { name: 'mb7_demo', arguments: { seed: '1' } } });
  const data = JSON.parse(call.result.content[0].text);
  assert.strictEqual(data.ok, false);
  assert.ok(data.failures.length >= 1);
  const shrink = handle({ id: 3, method: 'tools/call', params: { name: 'mb7_shrink', arguments: { model: MB7.DEMO_MODEL, seed: '1' } } });
  const s = JSON.parse(shrink.result.content[0].text);
  assert.strictEqual(s.ok, false);
  assert.ok(s.sequence.length <= s.originalLength);
});

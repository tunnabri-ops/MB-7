'use strict';
/* MB-7 — deterministic model-based testing.
 * Describe a system as a small model (state + actions + invariants), then
 * MB-7 generates seeded, reproducible action sequences, checks every
 * invariant after every step, optionally compares a real implementation
 * against the model, and shrinks any failure to a minimal replayable trace.
 * Zero dependencies. Works in Node and (via the web studio) the browser. */
const VERSION = '1.0.0';

/* ---------------- deterministic RNG ---------------- */
function hashSeed(seed) {
  const s = String(seed == null ? 1 : seed);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function createRng(seed) {
  let a = hashSeed(seed) || 1;
  const next = () => { // mulberry32
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(min, max) { return min + Math.floor(next() * (max - min + 1)); },
    float(min, max) { return min + next() * (max - min); },
    bool(p) { return next() < (p == null ? 0.5 : p); },
    pick(arr) { return arr[Math.floor(next() * arr.length)]; },
    weighted(items, weightOf) {
      let total = 0; for (const it of items) total += Math.max(0, weightOf(it));
      if (total <= 0) return items[0];
      let r = next() * total;
      for (const it of items) { r -= Math.max(0, weightOf(it)); if (r < 0) return it; }
      return items[items.length - 1];
    },
  };
}

/* ---------------- small safe expression language ----------------
 * For declarative (JSON) models: guards, effects and invariants are
 * expressions over state variables + action args, e.g.
 *   "balance >= amount && !frozen"   "items.length <= capacity"
 * No eval, no function calls except len/abs/min/max/includes. */
function tokenize(src) {
  const out = []; let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) { out.push({ t: 'op', v: two }); i += 2; continue; }
    if ('<>+-*/%!(),.[]'.includes(c)) { out.push({ t: 'op', v: c }); i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1, s = '';
      while (j < src.length && src[j] !== c) { if (src[j] === '\\') { s += src[j + 1]; j += 2; } else s += src[j++]; }
      if (j >= src.length) throw new Error(`unterminated string in "${src}"`);
      out.push({ t: 'str', v: s }); i = j + 1; continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      let j = i; while (j < src.length && /[0-9.]/.test(src[j])) j++;
      out.push({ t: 'num', v: Number(src.slice(i, j)) }); i = j; continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i; while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
      out.push({ t: 'id', v: src.slice(i, j) }); i = j; continue;
    }
    throw new Error(`unexpected character "${c}" in "${src}"`);
  }
  out.push({ t: 'eof', v: '' });
  return out;
}
const PRECEDENCE = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 };
function parseExpr(src) {
  const toks = tokenize(String(src)); let pos = 0;
  const peek = () => toks[pos];
  const eat = (v) => { if (peek().v !== v) throw new Error(`expected "${v}" in "${src}"`); pos++; };
  function primary() {
    const tk = toks[pos++];
    if (tk.t === 'num' || tk.t === 'str') return { k: 'lit', v: tk.v };
    if (tk.t === 'id') {
      if (tk.v === 'true') return { k: 'lit', v: true };
      if (tk.v === 'false') return { k: 'lit', v: false };
      if (tk.v === 'null') return { k: 'lit', v: null };
      if (peek().v === '(') {
        pos++; const args = [];
        if (peek().v !== ')') { args.push(expr(0)); while (peek().v === ',') { pos++; args.push(expr(0)); } }
        eat(')');
        if (!['len', 'abs', 'min', 'max', 'includes'].includes(tk.v)) throw new Error(`unknown function "${tk.v}" in "${src}"`);
        return { k: 'call', fn: tk.v, args };
      }
      return { k: 'id', v: tk.v };
    }
    if (tk.v === '(') { const e = expr(0); eat(')'); return e; }
    if (tk.v === '[') { const items = []; if (peek().v !== ']') { items.push(expr(0)); while (peek().v === ',') { pos++; items.push(expr(0)); } } eat(']'); return { k: 'arr', items }; }
    if (tk.v === '-' || tk.v === '!') return { k: 'un', op: tk.v, a: postfix() };
    throw new Error(`unexpected "${tk.v}" in "${src}"`);
  }
  function postfix() {
    let node = primary();
    for (;;) {
      if (peek().v === '.') { pos++; const id = toks[pos++]; if (id.t !== 'id') throw new Error(`expected property in "${src}"`); node = { k: 'prop', a: node, v: id.v }; }
      else if (peek().v === '[') { pos++; const idx = expr(0); eat(']'); node = { k: 'index', a: node, idx }; }
      else return node;
    }
  }
  function expr(minPrec) {
    let left = postfix();
    for (;;) {
      const op = peek().v, prec = PRECEDENCE[op];
      if (prec == null || prec < minPrec) return left;
      pos++;
      const right = expr(prec + 1);
      left = { k: 'bin', op, a: left, b: right };
    }
  }
  const ast = expr(0);
  if (peek().t !== 'eof') throw new Error(`trailing "${peek().v}" in "${src}"`);
  return ast;
}
function evalAst(node, env) {
  switch (node.k) {
    case 'lit': return node.v;
    case 'arr': return node.items.map((x) => evalAst(x, env));
    case 'id':
      if (!(node.v in env)) throw new Error(`unknown variable "${node.v}"`);
      return env[node.v];
    case 'prop': { const o = evalAst(node.a, env); return o == null ? undefined : o[node.v]; }
    case 'index': { const o = evalAst(node.a, env); return o == null ? undefined : o[evalAst(node.idx, env)]; }
    case 'un': { const v = evalAst(node.a, env); return node.op === '-' ? -v : !v; }
    case 'call': {
      const a = node.args.map((x) => evalAst(x, env));
      if (node.fn === 'len') return a[0] == null ? 0 : a[0].length;
      if (node.fn === 'abs') return Math.abs(a[0]);
      if (node.fn === 'min') return Math.min(...a);
      if (node.fn === 'max') return Math.max(...a);
      if (node.fn === 'includes') return Array.isArray(a[0]) && a[0].includes(a[1]);
      throw new Error(`unknown function ${node.fn}`);
    }
    case 'bin': {
      if (node.op === '&&') return !!evalAst(node.a, env) && !!evalAst(node.b, env);
      if (node.op === '||') return !!evalAst(node.a, env) || !!evalAst(node.b, env);
      const a = evalAst(node.a, env), b = evalAst(node.b, env);
      switch (node.op) {
        case '==': return a === b; case '!=': return a !== b;
        case '<': return a < b; case '<=': return a <= b; case '>': return a > b; case '>=': return a >= b;
        case '+': return a + b; case '-': return a - b; case '*': return a * b;
        case '/': return a / b; case '%': return a % b;
      }
    }
  }
  throw new Error('bad expression');
}
function compileExpr(src) { const ast = parseExpr(src); return (env) => evalAst(ast, env); }

/* ---------------- model normalisation ---------------- */
function clone(x) { return x === undefined ? undefined : JSON.parse(JSON.stringify(x)); }
function stableStringify(x) {
  if (x === null || typeof x !== 'object') return JSON.stringify(x);
  if (Array.isArray(x)) return '[' + x.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(x).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(x[k])).join(',') + '}';
}
function deepEqual(a, b) { return stableStringify(a) === stableStringify(b); }

function genArg(spec, rng) {
  if (!spec || typeof spec !== 'object') return null;
  if (Array.isArray(spec.choice)) return clone(rng.pick(spec.choice));
  if (Array.isArray(spec.values)) return clone(rng.pick(spec.values));
  const type = spec.type || (spec.int ? 'int' : spec.float ? 'float' : spec.bool ? 'bool' : 'int');
  if (type === 'bool') return rng.bool(spec.p);
  if (type === 'choice' || type === 'string') return clone(rng.pick(spec.values || spec.choice || ['']));
  const range = spec.int || spec.float || [spec.min == null ? 0 : spec.min, spec.max == null ? 10 : spec.max];
  return type === 'float' ? Math.round(rng.float(range[0], range[1]) * 1000) / 1000 : rng.int(range[0], range[1]);
}

function compileModel(input) {
  if (!input || typeof input !== 'object') throw new Error('model must be an object');
  const errors = [];
  const initial = typeof input.init === 'function' ? null : clone(input.initial || input.state || {});
  if (typeof input.init !== 'function' && !input.initial && !input.state) errors.push('model needs "initial" state (or an init() function)');
  let rawActions = input.actions;
  if (rawActions && !Array.isArray(rawActions)) rawActions = Object.entries(rawActions).map(([name, a]) => ({ name, ...a }));
  if (!Array.isArray(rawActions) || !rawActions.length) errors.push('model needs at least one action');
  const seen = new Set();
  const actions = (rawActions || []).map((a) => {
    if (!a.name) errors.push('every action needs a name');
    if (seen.has(a.name)) errors.push(`duplicate action "${a.name}"`);
    seen.add(a.name);
    if (a.weight != null && !(a.weight > 0)) errors.push(`action "${a.name}" weight must be > 0`);
    let whenFn = null, effects = null;
    try { if (typeof a.when === 'string') whenFn = compileExpr(a.when); } catch (e) { errors.push(`action "${a.name}" when: ${e.message}`); }
    if (a.effects) {
      const list = Array.isArray(a.effects) ? a.effects
        : Object.entries(a.effects).map(([set, to]) => ({ set, to }));
      effects = list.map((ef) => {
        const out = { ...ef };
        for (const key of ['to', 'by', 'value']) {
          if (typeof ef[key] === 'string') { try { out[key + 'Fn'] = compileExpr(ef[key]); } catch (e) { errors.push(`action "${a.name}" effect: ${e.message}`); } }
        }
        return out;
      });
    }
    if (typeof a.run !== 'function' && !effects) errors.push(`action "${a.name}" needs effects (JSON) or run(state,args) (JS)`);
    return { name: a.name, weight: a.weight == null ? 1 : a.weight, args: a.args || null, gen: a.gen || null,
      when: typeof a.when === 'function' ? a.when : (whenFn ? (state, args) => !!whenFn({ ...state, ...args }) : null),
      run: a.run || null, effects };
  });
  const invariants = (input.invariants || []).map((inv, i) => {
    if (typeof inv === 'function') return { name: inv.name || `invariant-${i + 1}`, check: inv };
    if (typeof inv === 'string') { try { const f = compileExpr(inv); return { name: inv, check: (s) => !!f({ ...s }) }; } catch (e) { errors.push(`invariant "${inv}": ${e.message}`); return { name: inv, check: () => true }; } }
    if (typeof inv.check === 'function') return { name: inv.name || `invariant-${i + 1}`, check: inv.check };
    if (typeof inv.expr === 'string') {
      try { const f = compileExpr(inv.expr); return { name: inv.name || inv.expr, check: (s) => !!f({ ...s }) }; }
      catch (e) { errors.push(`invariant "${inv.name || inv.expr}": ${e.message}`); return { name: inv.name || inv.expr, check: () => true }; }
    }
    errors.push(`invariant ${i + 1} needs expr or check()`);
    return { name: `invariant-${i + 1}`, check: () => true };
  });
  return { name: input.name || 'unnamed-model', description: input.description || '',
    init: typeof input.init === 'function' ? input.init : () => clone(initial),
    initial, actions, invariants, errors, source: input };
}
function validateModel(input, opts) {
  let model;
  try { model = compileModel(input); } catch (e) { return { ok: false, errors: [e.message], warnings: [] }; }
  const warnings = [];
  if (!model.invariants.length) warnings.push('no invariants — MB-7 can only check crashes and SUT mismatches');
  if (opts && opts.probe) {
    const r = explore(model, { seed: opts.seed || 1, runs: 20, steps: 60 });
    for (const a of model.actions) if (!r.actionCounts[a.name]) warnings.push(`action "${a.name}" never fired in a 20x60 probe (guard too strict?)`);
  }
  return { ok: model.errors.length === 0, errors: model.errors, warnings, model };
}

/* ---------------- running ---------------- */
function applyAction(model, state, action, args) {
  if (action.run) { const r = action.run(state, args); return r === undefined ? state : r; }
  const env = () => ({ ...state, ...args });
  for (const ef of action.effects || []) {
    if (ef.set) state[ef.set] = ef.toFn ? ef.toFn(env()) : clone(ef.to);
    else if (ef.add) state[ef.add] = (state[ef.add] || 0) + (ef.byFn ? ef.byFn(env()) : ef.by);
    else if (ef.push) { if (!Array.isArray(state[ef.push])) state[ef.push] = []; state[ef.push].push(ef.valueFn ? ef.valueFn(env()) : clone(ef.value)); }
    else if (ef.pop) { if (Array.isArray(state[ef.pop])) state[ef.pop].pop(); }
    else if (ef.toggle) state[ef.toggle] = !state[ef.toggle];
    else if (ef.remove) { const v = ef.valueFn ? ef.valueFn(env()) : ef.value; if (Array.isArray(state[ef.remove])) state[ef.remove] = state[ef.remove].filter((x) => x !== v); }
  }
  return state;
}
function checkInvariants(model, state, ctx) {
  for (const inv of model.invariants) {
    let ok;
    try { ok = inv.check(clone(state), ctx); } catch (e) { return { invariant: inv.name, message: `invariant threw: ${e.message}` }; }
    if (ok === false || typeof ok === 'string') return { invariant: inv.name, message: typeof ok === 'string' ? ok : `invariant "${inv.name}" violated` };
  }
  return null;
}
/* sut (optional): { reset(), apply(name,args), observe() } — observe() keys
 * are compared against the model state after every step. */
function runSequence(modelInput, sequence, opts) {
  const model = modelInput.actions && modelInput.init && modelInput.errors ? modelInput : compileModel(modelInput);
  opts = opts || {};
  let state = model.init();
  const trace = [];
  const sut = opts.sut || null;
  if (sut && sut.reset) sut.reset();
  const fail = (step, f) => ({ ok: false, model: model.name, seed: opts.seed == null ? null : opts.seed,
    failure: { step, ...f }, trace, sequence: clone(sequence).slice(0, Math.max(0, step + 1)), finalState: clone(state) });
  let bad = checkInvariants(model, state, { step: -1, action: null });
  if (bad) return fail(-1, bad);
  for (let i = 0; i < sequence.length; i++) {
    const step = sequence[i];
    const action = model.actions.find((a) => a.name === step.action);
    if (!action) return fail(i, { invariant: 'unknown-action', message: `unknown action "${step.action}"` });
    const args = step.args || {};
    let applicable = true;
    try { if (action.when) applicable = !!action.when(clone(state), clone(args)); }
    catch (e) { return fail(i, { invariant: 'guard-error', message: `${action.name} guard threw: ${e.message}` }); }
    if (!applicable) {
      // The model says this action must be rejected. Without an implementation
      // it is simply skipped; with one, we still attempt it — a correct
      // implementation rejects it too, a buggy one changes state and the
      // comparison below catches exactly that.
      trace.push({ step: i, action: action.name, args: clone(args), skipped: true, attempted: !!sut, state: clone(state) });
      if (sut) {
        try { sut.apply(action.name, clone(args)); } catch (e) { return fail(i, { invariant: 'sut-error', message: `implementation threw on rejected ${action.name}: ${e.message}` }); }
        if (sut.observe) {
          const observed = sut.observe();
          if (observed && typeof observed === 'object') {
            for (const k of Object.keys(observed)) {
              if (!deepEqual(observed[k], state[k])) return fail(i, { invariant: 'sut-mismatch',
                message: `${action.name} should have been rejected but implementation changed ${k} to ${stableStringify(observed[k])} (model ${k}=${stableStringify(state[k])})` });
            }
          }
        }
      }
      continue;
    }
    const before = clone(state);
    try { state = applyAction(model, state, action, clone(args)); }
    catch (e) { trace.push({ step: i, action: action.name, args: clone(args), state: clone(state) }); return fail(i, { invariant: 'action-error', message: `${action.name} threw: ${e.message}` }); }
    trace.push({ step: i, action: action.name, args: clone(args), before, state: clone(state) });
    if (sut) {
      try { sut.apply(action.name, clone(args)); } catch (e) { return fail(i, { invariant: 'sut-error', message: `implementation threw on ${action.name}: ${e.message}` }); }
      if (sut.observe) {
        const observed = sut.observe();
        if (observed && typeof observed === 'object') {
          for (const k of Object.keys(observed)) {
            if (!deepEqual(observed[k], state[k])) return fail(i, { invariant: 'sut-mismatch',
              message: `after ${action.name}: implementation ${k}=${stableStringify(observed[k])} but model ${k}=${stableStringify(state[k])}` });
          }
        }
      }
    }
    bad = checkInvariants(model, state, { step: i, action: action.name, args });
    if (bad) return fail(i, bad);
  }
  return { ok: true, model: model.name, seed: opts.seed == null ? null : opts.seed, trace, sequence: clone(sequence), finalState: clone(state) };
}
function generateSequence(modelInput, opts) {
  const model = modelInput.errors ? modelInput : compileModel(modelInput);
  opts = opts || {};
  const rng = createRng(opts.seed == null ? 1 : opts.seed);
  const steps = opts.steps || 50;
  let state = model.init();
  const sequence = [];
  for (let i = 0; i < steps; i++) {
    // generate args first, then keep only actions whose guard passes
    const candidates = [];
    for (const action of model.actions) {
      let args = {};
      if (action.gen) args = action.gen(rng, clone(state)) || {};
      else if (action.args) for (const [k, spec] of Object.entries(action.args)) args[k] = genArg(spec, rng);
      let ok = true;
      try { if (action.when) ok = !!action.when(clone(state), clone(args)); } catch { ok = false; }
      if (ok || opts.ignoreGuards) candidates.push({ action, args, applicable: ok });
    }
    if (!candidates.length) break; // dead end: no applicable action
    const chosen = rng.weighted(candidates, (c) => c.action.weight);
    sequence.push({ action: chosen.action.name, args: chosen.args });
    if (!chosen.applicable) continue; // model rejects it; only an SUT comparison can fail here
    try { state = applyAction(model, state, chosen.action, clone(chosen.args)); } catch { break; }
    if (checkInvariants(model, state, { step: i })) break; // stop at first failure, trace stays minimal-ish
  }
  return sequence;
}
function explore(modelInput, opts) {
  const model = modelInput.errors ? modelInput : compileModel(modelInput);
  opts = opts || {};
  const runs = opts.runs || 50, steps = opts.steps || 100, seed = opts.seed == null ? 1 : opts.seed;
  const actionCounts = {}; const states = new Set(); const transitions = new Set();
  const failures = []; const seenFailures = new Set();
  let totalSteps = 0, skipped = 0;
  for (let r = 0; r < runs; r++) {
    const runSeed = `${seed}:${r}`;
    const sequence = generateSequence(model, { seed: runSeed, steps,
      ignoreGuards: opts.attemptInvalid != null ? opts.attemptInvalid : !!(opts.sutFactory || opts.sut) });
    const result = runSequence(model, sequence, { seed: runSeed, sut: opts.sutFactory ? opts.sutFactory() : opts.sut });
    totalSteps += result.trace.length;
    for (const t of result.trace) {
      actionCounts[t.action] = (actionCounts[t.action] || 0) + 1;
      if (t.skipped) { skipped++; continue; }
      states.add(stableStringify(t.state));
      if (t.before) transitions.add(`${stableStringify(t.before)} --${t.action}--> ${stableStringify(t.state)}`);
    }
    if (!result.ok) {
      const key = result.failure.invariant;
      if (!seenFailures.has(key)) { seenFailures.add(key); failures.push(result); }
    }
  }
  return { model: model.name, seed, runs, stepsPerRun: steps, totalSteps, skipped,
    distinctStates: states.size, distinctTransitions: transitions.size,
    actionCounts, uncoveredActions: model.actions.map((a) => a.name).filter((n) => !actionCounts[n]),
    failures, ok: failures.length === 0 };
}

/* ---------------- shrinking ---------------- */
function shrink(modelInput, sequence, opts) {
  const model = modelInput.errors ? modelInput : compileModel(modelInput);
  opts = opts || {};
  const sutFactory = opts.sutFactory || (opts.sut ? () => opts.sut : null);
  const original = runSequence(model, sequence, { sut: sutFactory ? sutFactory() : null });
  if (original.ok) return { ok: true, sequence: clone(sequence), shrunk: false, message: 'sequence does not fail — nothing to shrink' };
  const target = original.failure.invariant;
  const stillFails = (seq) => {
    const r = runSequence(model, seq, { sut: sutFactory ? sutFactory() : null });
    return !r.ok && r.failure.invariant === target;
  };
  let seq = clone(sequence).slice(0, original.failure.step + 1);
  let checks = 0;
  const simpler = (v, spec) => {
    let out = [];
    if (typeof v === 'number' && v !== 0) out = [0, 1, -1, Math.trunc(v / 2), v - Math.sign(v)];
    else if (typeof v === 'boolean' && v) out = [false];
    else if (typeof v === 'string' && v) out = [''];
    out = out.filter((x, idx, a) => x !== v && a.indexOf(x) === idx);
    if (spec && typeof v === 'number') { // stay inside the declared generator range
      const range = spec.int || spec.float || [spec.min, spec.max];
      if (range[0] != null) out = out.filter((x) => x >= range[0]);
      if (range[1] != null) out = out.filter((x) => x <= range[1]);
    }
    return out;
  };
  // Alternate chunk removal and arg simplification until neither helps:
  // simpler args can make earlier steps removable, and vice versa.
  for (let round = 0; round < 6; round++) {
    const beforeRound = stableStringify(seq);
    let chunk = Math.max(1, Math.floor(seq.length / 2));
    while (chunk >= 1) {
      let i = 0, progressed = false;
      while (i < seq.length) {
        const candidate = seq.slice(0, i).concat(seq.slice(i + chunk));
        checks++;
        if (candidate.length && stillFails(candidate)) { seq = candidate; progressed = true; }
        else i += chunk;
      }
      if (!progressed) chunk = Math.floor(chunk / 2);
    }
    for (let pass = 0; pass < 12; pass++) {
      let changed = false;
      for (let i = 0; i < seq.length; i++) {
        const action = model.actions.find((a) => a.name === seq[i].action);
        for (const key of Object.keys(seq[i].args || {})) {
          for (const cand of simpler(seq[i].args[key], action && action.args ? action.args[key] : null)) {
            const trial = clone(seq); trial[i].args[key] = cand; checks++;
            if (stillFails(trial)) { seq = trial; changed = true; break; }
          }
        }
      }
      if (!changed) break;
    }
    if (stableStringify(seq) === beforeRound) break;
  }
  const result = runSequence(model, seq, { sut: sutFactory ? sutFactory() : null });
  return { ok: false, shrunk: true, target, originalLength: sequence.length, sequence: seq,
    failure: result.failure, finalState: result.finalState, checks };
}
function makeTrace(modelInput, result, seed) {
  return { tool: 'MB-7', version: VERSION, model: result.model, seed: seed == null ? result.seed : seed,
    sequence: result.sequence, failure: result.failure || null, finalState: result.finalState };
}
function formatSequence(sequence) {
  return sequence.map((s, i) => {
    const args = Object.entries(s.args || {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ');
    return `${String(i + 1).padStart(3)}. ${s.action}${args ? `(${args})` : ''}`;
  }).join('\n');
}

const DEMO_MODEL = {
  name: 'bank-account',
  description: 'A bank account that must never go negative and never exceed its daily limit.',
  initial: { balance: 100, frozen: false, withdrawnToday: 0 },
  actions: [
    { name: 'deposit', weight: 3, args: { amount: { type: 'int', min: 1, max: 200 } },
      effects: [{ add: 'balance', by: 'amount' }] },
    { name: 'withdraw', weight: 3, when: '!frozen', args: { amount: { type: 'int', min: 1, max: 150 } },
      effects: [{ add: 'balance', by: '-amount' }, { add: 'withdrawnToday', by: 'amount' }] },
    { name: 'freeze', weight: 1, effects: [{ set: 'frozen', to: 'true' }] },
    { name: 'unfreeze', weight: 1, effects: [{ set: 'frozen', to: 'false' }] },
    { name: 'newDay', weight: 1, effects: [{ set: 'withdrawnToday', to: '0' }] },
  ],
  invariants: [
    { name: 'balance-never-negative', expr: 'balance >= 0' },
    { name: 'daily-limit', expr: 'withdrawnToday <= 300' },
  ],
};

const MB7 = { VERSION, createRng, hashSeed, parseExpr, compileExpr, compileModel, validateModel,
  runSequence, generateSequence, explore, shrink, makeTrace, formatSequence, stableStringify, deepEqual, DEMO_MODEL };
if (typeof module !== 'undefined' && module.exports) module.exports = MB7;
if (typeof window !== 'undefined') window.MB7 = MB7;

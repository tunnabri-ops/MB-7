#!/usr/bin/env node
'use strict';
/* MB-7 CLI — deterministic model-based testing.
 *   mb7 demo                          explore the built-in bank model (it has a bug)
 *   mb7 validate model.json           check a model, probe for dead actions
 *   mb7 explore model.json            many seeded runs + coverage + failures
 *   mb7 run model.json --seed 42      one seeded run, full trace
 *   mb7 shrink model.json --seed 42   find a failure, shrink to minimal repro
 *   mb7 replay model.json trace.json  replay a saved trace exactly
 *   mb7 init [model.json]             scaffold a starter model
 *   mb7 serve [--port 4187]           local web studio
 * Models are JSON (declarative) or JS modules exporting a model object.
 * --sut impl.js compares a real implementation ({reset,apply,observe})
 * against the model after every step. Exit 1 when a failure is found. */
const fs = require('fs');
const path = require('path');
const http = require('http');
const MB7 = require('./mb7');

function opt(args, name, dflt) { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; }
function positional(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) { i++; continue; }
    out.push(args[i]);
  }
  return out;
}
function loadModel(file) {
  if (!file) return MB7.DEMO_MODEL;
  const full = path.resolve(file);
  if (full.endsWith('.json')) return JSON.parse(fs.readFileSync(full, 'utf8'));
  const mod = require(full);
  return mod.default || mod.model || mod;
}
function loadSutFactory(args) {
  const file = opt(args, '--sut', null);
  if (!file) return null;
  const mod = require(path.resolve(file));
  const factory = mod.createSut || mod.default || mod;
  return () => (typeof factory === 'function' ? factory() : factory);
}
const USAGE = `MB-7 ${MB7.VERSION} — deterministic model-based testing
usage:
  mb7 demo [--seed N] [--runs N] [--steps N]     explore the built-in bank model
  mb7 validate <model.json|.js>                  check model + probe dead actions
  mb7 explore <model> [--seed N] [--runs N] [--steps N] [--sut impl.js] [--json]
  mb7 run <model> [--seed N] [--steps N] [--sut impl.js] [--json]
  mb7 shrink <model> [--seed N] [--runs N] [--steps N] [--sut impl.js] [--out trace.json]
  mb7 replay <model> <trace.json> [--sut impl.js]
  mb7 init [file]                                write a starter model
  mb7 serve [--port 4187]                        local web studio`;

function reportExplore(r, json) {
  if (json) { console.log(JSON.stringify({ ...r, failures: r.failures.map((f) => MB7.makeTrace(null, f)) }, null, 2)); return; }
  console.log(`MB-7 explore "${r.model}" — seed ${r.seed}, ${r.runs} runs x up to ${r.stepsPerRun} steps`);
  console.log(`steps executed ${r.totalSteps} · distinct states ${r.distinctStates} · distinct transitions ${r.distinctTransitions}`);
  console.log('actions: ' + Object.entries(r.actionCounts).map(([k, v]) => `${k}=${v}`).join('  '));
  if (r.uncoveredActions.length) console.log(`never fired: ${r.uncoveredActions.join(', ')}`);
  if (r.ok) console.log('✓ no invariant violated, no mismatch found');
  for (const f of r.failures) {
    console.log(`\n✗ ${f.failure.invariant} at step ${f.failure.step + 1} (seed ${f.seed}): ${f.failure.message}`);
    console.log(MB7.formatSequence(f.sequence));
    console.log(`final state: ${JSON.stringify(f.finalState)}`);
    console.log('shrink it:  mb7 shrink <model> --seed ' + String(f.seed).split(':')[0]);
  }
}

async function main(argv) {
  const [cmd, ...args] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') { console.log(USAGE); return 0; }
  const seed = opt(args, '--seed', '1');
  const runs = Number(opt(args, '--runs', cmd === 'demo' ? 50 : 50));
  const steps = Number(opt(args, '--steps', 100));
  const json = args.includes('--json');
  const files = positional(args);

  if (cmd === 'demo' || cmd === 'explore') {
    const model = cmd === 'demo' ? MB7.DEMO_MODEL : loadModel(files[0]);
    const v = MB7.validateModel(model);
    if (!v.ok) { console.error('invalid model:\n' + v.errors.map((e) => '  - ' + e).join('\n')); return 2; }
    const r = MB7.explore(v.model, { seed, runs, steps, sutFactory: loadSutFactory(args) });
    reportExplore(r, json);
    return r.ok ? 0 : 1;
  }
  if (cmd === 'validate') {
    const v = MB7.validateModel(loadModel(files[0]), { probe: true, seed });
    for (const e of v.errors) console.log(`error: ${e}`);
    for (const w of v.warnings) console.log(`warning: ${w}`);
    console.log(v.ok ? `✓ model "${v.model.name}" is valid (${v.model.actions.length} actions, ${v.model.invariants.length} invariants)` : '✗ model is invalid');
    return v.ok ? 0 : 2;
  }
  if (cmd === 'run') {
    const model = MB7.compileModel(loadModel(files[0]));
    const sutFactory = loadSutFactory(args);
    const sequence = MB7.generateSequence(model, { seed, steps });
    const r = MB7.runSequence(model, sequence, { seed, sut: sutFactory ? sutFactory() : null });
    if (json) console.log(JSON.stringify(MB7.makeTrace(model, r, seed), null, 2));
    else {
      for (const t of r.trace) console.log(`${String(t.step + 1).padStart(3)}. ${t.action}(${Object.entries(t.args).map(([k, val]) => `${k}=${JSON.stringify(val)}`).join(', ')})${t.skipped ? ' [skipped: guard]' : ''} -> ${JSON.stringify(t.state)}`);
      console.log(r.ok ? `✓ ${r.trace.length} steps, all invariants held (seed ${seed})`
        : `✗ ${r.failure.invariant} at step ${r.failure.step + 1}: ${r.failure.message}`);
    }
    return r.ok ? 0 : 1;
  }
  if (cmd === 'shrink') {
    const model = MB7.compileModel(loadModel(files[0]));
    const sutFactory = loadSutFactory(args);
    const r = MB7.explore(model, { seed, runs, steps, sutFactory });
    if (r.ok) { console.log(`✓ no failure in ${runs} runs (seed ${seed}) — nothing to shrink`); return 0; }
    const f = r.failures[0];
    const s = MB7.shrink(model, f.sequence, { sutFactory });
    console.log(`✗ ${s.target}: ${f.sequence.length} steps -> ${s.sequence.length} steps (${s.checks} shrink checks)`);
    console.log(MB7.formatSequence(s.sequence));
    console.log(`final state: ${JSON.stringify(s.finalState)}`);
    const out = opt(args, '--out', null);
    if (out) {
      const trace = { tool: 'MB-7', version: MB7.VERSION, model: model.name, seed: f.seed, sequence: s.sequence, failure: s.failure, finalState: s.finalState };
      fs.writeFileSync(out, JSON.stringify(trace, null, 2) + '\n');
      console.log(`trace saved: ${out}  (replay: mb7 replay <model> ${out})`);
    }
    return 1;
  }
  if (cmd === 'replay') {
    const model = MB7.compileModel(loadModel(files[0]));
    const trace = JSON.parse(fs.readFileSync(path.resolve(files[1]), 'utf8'));
    const sutFactory = loadSutFactory(args);
    const r = MB7.runSequence(model, trace.sequence, { seed: trace.seed, sut: sutFactory ? sutFactory() : null });
    console.log(MB7.formatSequence(trace.sequence));
    console.log(r.ok ? '✓ replay passed — the failure no longer reproduces (fixed?)'
      : `✗ replay reproduced ${r.failure.invariant} at step ${r.failure.step + 1}: ${r.failure.message}`);
    return r.ok ? 0 : 1;
  }
  if (cmd === 'init') {
    const file = files[0] || 'model.json';
    if (fs.existsSync(file)) { console.error(`${file} already exists`); return 2; }
    fs.writeFileSync(file, JSON.stringify(MB7.DEMO_MODEL, null, 2) + '\n');
    console.log(`wrote ${file} — try: mb7 explore ${file}`);
    return 0;
  }
  if (cmd === 'serve') {
    const port = Number(opt(args, '--port', 4187));
    const webDir = path.join(__dirname, '..', 'web');
    const server = http.createServer((req, res) => {
      if (req.url === '/mb7.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(fs.readFileSync(path.join(__dirname, 'mb7.js'))); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(webDir, 'index.html')));
    });
    server.listen(port, () => console.log(`MB-7 studio: http://localhost:${port}`));
    return new Promise(() => {});
  }
  console.error(`unknown command "${cmd}"\n\n${USAGE}`);
  return 2;
}
if (require.main === module) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }).catch((e) => { console.error(e.message); process.exitCode = 2; });
module.exports = { main };

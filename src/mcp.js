#!/usr/bin/env node
'use strict';
/* MB-7 MCP stdio server — newline-delimited JSON-RPC, zero dependencies.
 * Tools: mb7_validate, mb7_explore, mb7_shrink, mb7_demo.
 * Models are passed as JSON objects (the declarative format). */
const MB7 = require('./mb7');

const modelProp = { type: 'object', description: 'Declarative model: {name, initial, actions:[{name,weight,when,args,effects}], invariants:[{name,expr}]}' };
const TOOLS = [
  { name: 'mb7_validate', description: 'Validate a declarative MB-7 model and probe for actions that never fire.',
    inputSchema: { type: 'object', properties: { model: modelProp }, required: ['model'] } },
  { name: 'mb7_explore', description: 'Run many seeded action sequences against a model, check invariants after every step, and return coverage plus any failures with replayable sequences. Same seed = same result, always.',
    inputSchema: { type: 'object', properties: { model: modelProp, seed: { type: 'string' }, runs: { type: 'number' }, steps: { type: 'number' } }, required: ['model'] } },
  { name: 'mb7_shrink', description: 'Find a failing sequence for a model and shrink it to a minimal reproduction (delta debugging + argument simplification).',
    inputSchema: { type: 'object', properties: { model: modelProp, seed: { type: 'string' }, runs: { type: 'number' }, steps: { type: 'number' } }, required: ['model'] } },
  { name: 'mb7_demo', description: 'Explore the built-in bank-account demo model, which contains a real bug MB-7 finds and shrinks.',
    inputSchema: { type: 'object', properties: { seed: { type: 'string' } } } },
];
function summariseExplore(r) {
  return { model: r.model, seed: r.seed, runs: r.runs, totalSteps: r.totalSteps,
    distinctStates: r.distinctStates, distinctTransitions: r.distinctTransitions,
    actionCounts: r.actionCounts, uncoveredActions: r.uncoveredActions, ok: r.ok,
    failures: r.failures.map((f) => ({ seed: f.seed, failure: f.failure, sequence: f.sequence, finalState: f.finalState })) };
}
function callTool(name, args) {
  args = args || {};
  if (name === 'mb7_validate') { const v = MB7.validateModel(args.model, { probe: true }); return { ok: v.ok, errors: v.errors, warnings: v.warnings }; }
  if (name === 'mb7_explore') return summariseExplore(MB7.explore(args.model, { seed: args.seed || 1, runs: args.runs || 50, steps: args.steps || 100 }));
  if (name === 'mb7_shrink') {
    const model = MB7.compileModel(args.model);
    const r = MB7.explore(model, { seed: args.seed || 1, runs: args.runs || 50, steps: args.steps || 100 });
    if (r.ok) return { ok: true, message: 'no failure found — nothing to shrink' };
    const s = MB7.shrink(model, r.failures[0].sequence);
    return { ok: false, target: s.target, originalLength: s.originalLength, sequence: s.sequence, failure: s.failure, finalState: s.finalState };
  }
  if (name === 'mb7_demo') return summariseExplore(MB7.explore(MB7.DEMO_MODEL, { seed: args.seed || 1, runs: 50, steps: 100 }));
  throw new Error(`unknown tool "${name}"`);
}
function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    if (method === 'initialize') return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mb-7', version: MB7.VERSION } });
    if (method === 'notifications/initialized') return null;
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: TOOLS });
    if (method === 'tools/call') return reply({ content: [{ type: 'text', text: JSON.stringify(callTool(params.name, params.arguments)) }] });
    return fail(-32601, `method not found: ${method}`);
  } catch (e) { return fail(-32000, String(e.message || e)); }
}
if (require.main === module) {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk; let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim(); buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      const out = handle(msg);
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    }
  });
}
module.exports = { handle, TOOLS };

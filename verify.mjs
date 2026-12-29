import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { assertBoundReceipt, isBindTemplate, bindOrder, preflightAgent, decide, nextOrder, LIMITS } from './core.mjs';
import { runFlow } from './verify-flow.mjs';
import { parseApiKeyDocument, parseBindMetadataDocument, readBindMetadata, readPredictedApiKey } from './secrets.mjs';
import { resolveBindIdentity } from './bind.mjs';

const started = Date.now();
const checks = [];
function check(name, fn) { fn(); checks.push(name); }
async function runNode(file, args, env, timeoutMs = 5_000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [resolve(file), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let closed = false;
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { if (!closed) child.kill(); }, timeoutMs);
    child.on('error', (error) => { clearTimeout(timer); rejectRun(error); });
    child.on('close', (code, signal) => { closed = true; clearTimeout(timer); resolveRun({ code, signal, stdout, stderr }); });
  });
}
const expected = { slug: 'predicted-crypto-week-02', accountId: 'acct_demo', agentId: 'agt_demo', handle: 'northstar' };
const agent = { agent: { id: expected.agentId, handle: expected.handle, name: 'Northstar Macro', avatar_url: 'custom.png', status: 'active' }, created_at: '2026-12-28T21:55:00Z', status: 'active' };
const window = { asset_class: 'crypto', gates: { pre_window_fills: 0 } };
const now = Date.parse('2026-12-29T12:00:00Z');
const quote = { bid: 99990, ask: 100010, at: now };
const state = { day: '2026-12-29', dayHigh: 10_000, halted: false, seq: 0 };

check('root PREDICTED file is either placeholder or a complete signed receipt', () => {
  const root = JSON.parse(readFileSync(resolve('PREDICTED.json'), 'utf8'));
  if (isBindTemplate(root)) assert.ok(true);
  else assert.equal(assertBoundReceipt(root, { handle: root.handle, agentId: root.receipt?.agent_id }), root);
});

check('bind wire and profile rejection', () => {
  const order = bindOrder(expected);
  assert.deepEqual(Object.keys(order), ['client_order_id', 'symbol', 'asset_class', 'side', 'type', 'qty', 'limit_price', 'time_in_force']);
  assert.match(order.client_order_id, /^mf1:[a-z2-7]{40}$/); assert.equal(order.symbol, 'BTC-USD');
  assert.equal(preflightAgent(agent, window, expected), true);
  assert.throws(() => preflightAgent({ ...agent, agent: { ...agent.agent, avatar_url: '' } }, window, expected), /avatar/);
  assert.throws(() => preflightAgent(agent, { asset_class: 'crypto', gates: { pre_window_fills: 1 } }, expected), /pre_window/);
  assert.throws(() => preflightAgent({ ...agent, agent: { ...agent.agent, id: 'wrong' } }, window, expected), /identity/);
  assert.throws(() => preflightAgent({ ...agent, created_at: undefined }, window, expected), /timestamps/);
  assert.throws(() => preflightAgent({ ...agent, status: 'retired' }, window, expected), /conflict/);
  assert.throws(() => preflightAgent(agent, { gates: { pre_window_fills: 0 } }, expected), /asset_class/);
  assert.throws(() => preflightAgent(agent, window, { ...expected, slug: 'other' }), /slug/);
  assert.throws(() => preflightAgent({ ...agent, agent: { ...agent.agent, name: 'bot123' } }, window, expected), /display name/);
  const boundFixture = { handle: expected.handle, order: { id: 'order-fixture', agent_id: expected.agentId, client_order_id: order.client_order_id, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc' }, receipt: { agent_id: expected.agentId, order_id: 'order-fixture', client_order_id: order.client_order_id, signature: `${'A'.repeat(86)}==` } };
  assert.equal(assertBoundReceipt(boundFixture, { handle: expected.handle, agentId: expected.agentId }), boundFixture);
  assert.throws(() => assertBoundReceipt({ ...boundFixture, receipt: { ...boundFixture.receipt, agent_id: 'other' } }, { handle: expected.handle, agentId: expected.agentId }), /agent id/);
  assert.throws(() => bindOrder({ ...expected, agentId: '' }), /agent id/);
  assert.throws(() => assertBoundReceipt({ template: 'predicted-crypto-week-02/unbound-v1', handle: null, order: null, receipt: null }), /unbound template/);
});
check('tag counter persists across restarts', () => {
  const one = nextOrder({ seq: 12 }, 'abcdef12');
  const two = nextOrder(JSON.parse(JSON.stringify({ seq: one.seq })), 'abcdef12');
  assert.equal(one.client_order_id, 'mf1.abcdef12.13'); assert.equal(two.client_order_id, 'mf1.abcdef12.14');
});
check('unsupported and unsafe quotes are refused', () => {
  assert.equal(decide({ symbol: 'AAPL-USD', quote, now, equity: 10_000, position: {}, state, signal: { direction: 'up', edgeBps: 20 } }).action, 'skip');
  for (const unsafe of [null, { ...quote, at: now - 30_000 }, { ...quote, bid: 100100, ask: 100000 }, { ...quote, ask: 100200 }]) {
    assert.equal(decide({ symbol: 'BTC-USD', quote: unsafe, now, equity: 10_000, position: {}, state, signal: { direction: 'up', edgeBps: 30 } }).action, 'skip');
  }
});
check('small spot orders and unresolved-order lock', () => {
  const entry = decide({ symbol: 'BTC-USD', quote, now, equity: 10_000, position: { qty: '0' }, state, signal: { direction: 'up', edgeBps: 20 } });
  assert.equal(entry.side, 'buy'); assert.equal(entry.type, 'limit'); assert.equal(entry.time_in_force, 'gtc'); assert.equal(Number(entry.notional), 500);
  assert.ok(Number(entry.notional) / 10_000 <= 0.25);
  assert.match(decide({ symbol: 'BTC-USD', quote, now, equity: 10_000, position: {}, state: { ...state, pending: { id: 'x' } }, signal: { direction: 'up', edgeBps: 20 } }).reason, /locked/);
});
check('single stop, take profit, daily stop, and UTC reset', () => {
  const stop = decide({ symbol: 'ETH-USD', quote: { bid: 99_400, ask: 99_420, at: now }, now, equity: 9_940, position: { qty: '0.1', avg_cost: 100_000 }, state, signal: { direction: 'flat' } });
  assert.equal(stop.side, 'sell'); assert.equal(stop.type, 'market'); assert.equal(stop.qty, '0.1');
  const take = decide({ symbol: 'ETH-USD', quote: { bid: 100_500, ask: 100_520, at: now }, now, equity: 9_940, position: { qty: '0.1', avg_cost: 100_000 }, state, signal: { direction: 'flat' } });
  assert.equal(take.side, 'sell'); assert.equal(take.type, 'limit');
  assert.equal(decide({ symbol: 'BTC-USD', quote, now, equity: 9_940, position: {}, state, signal: { direction: 'up', edgeBps: 20 } }).action, 'halt');
  const tomorrow = decide({ symbol: 'BTC-USD', quote: { ...quote, at: now + 86400000 }, now: now + 86400000, equity: 9_940, position: {}, state: { ...state, halted: true }, signal: { direction: 'up', edgeBps: 20 } });
  assert.equal(tomorrow.state.day, '2026-12-30'); assert.equal(tomorrow.state.halted, false);
});
check('MIT license is complete and has SPDX; truncation and missing SPDX fail', () => {
  const actual = readFileSync(resolve('LICENSE'), 'utf8').replace(/\r\n?/g, '\n');
  const body = `MIT License

Copyright (c) 2026 make.fun entrants

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
  const valid = (text) => text === `SPDX-License-Identifier: MIT\n\n${body}`;
  assert.ok(valid(actual)); assert.ok(!valid(actual.slice(0, -15)));
  assert.ok(!valid(actual.replace('SPDX-License-Identifier: MIT\n', '')));
});
check('key reader supports raw, key/value, JSON, BOM/CRLF and env priority without leaking errors', () => {
  const raw = 'raw-fixture-value-01'; const multi = 'multi-fixture-value-02'; const json = 'json-fixture-value-03';
  assert.ok(parseApiKeyDocument(`\uFEFF${raw}\r\n`) === raw);
  assert.ok(parseApiKeyDocument(`\uFEFFOTHER=ignore-me\r\nCT_API_KEY=${multi}\r\nMODE=fixture\r\n`) === multi);
  assert.ok(parseApiKeyDocument(`\uFEFF{\r\n  "other": "ignore-me",\r\n  "api_key": "${json}"\r\n}\r\n`) === json);
  const forbidden = [
    `{ "PREDICTED_API_KEY": "one-fixture", "CT_API_KEY": "two-fixture" }`,
    'PREDICTED_API_KEY=one-fixture\nCT_API_KEY=two-fixture',
    '{ "PREDICTED_API_KEY": "truncated-fixture',
    'WRONG_FIELD=wrong-fixture',
    'PREDICTED_API_KEY=',
    '\uFEFF\r\n',
  ];
  for (const document of forbidden) {
    let error;
    try { parseApiKeyDocument(document); } catch (caught) { error = caught; }
    assert.ok(error instanceof Error);
    assert.ok(!['one-fixture', 'two-fixture', 'truncated-fixture', 'wrong-fixture'].some((value) => error.message.includes(value)));
  }
  const dir = mkdtempSync(join(tmpdir(), 'predicted-key-fixture-'));
  try {
    const filePath = join(dir, 'fictional-key.txt'); writeFileSync(filePath, `\uFEFFPREDICTED_API_KEY=${multi}\r\n`);
    let read = false;
    const priority = readPredictedApiKey({ envValue: raw, filePath, readFile: () => { read = true; throw new Error('fixture'); } });
    assert.ok(priority === raw); assert.ok(!read);
    let invalidEnvError;
    try { readPredictedApiKey({ envValue: 'WRONG_FIELD=decoy-fixture', filePath, readFile: () => { read = true; return multi; } }); } catch (caught) { invalidEnvError = caught; }
    assert.ok(invalidEnvError instanceof Error); assert.ok(!read); assert.ok(!invalidEnvError.message.includes('decoy-fixture'));
    assert.ok(readPredictedApiKey({ envValue: '', filePath }) === multi);
    let missingError;
    try { readPredictedApiKey({ envValue: '', filePath: join(dir, 'missing-fixture-file') }); } catch (caught) { missingError = caught; }
    assert.ok(missingError instanceof Error); assert.ok(!missingError.message.includes('missing-fixture-file'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
check('bind metadata fallback, per-field environment priority, required account, and offline wire fields', () => {
  const fixture = '\uFEFFagent_id=fixture-agent\r\nhandle=fixture-handle\r\naccount_id=fixture-account\r\nPREDICTED_API_KEY=fixture-api-key\r\n';
  const metadata = parseBindMetadataDocument(fixture);
  assert.deepEqual(metadata, { agent_id: 'fixture-agent', handle: 'fixture-handle', account_id: 'fixture-account' });
  assert.deepEqual(parseBindMetadataDocument('legacy-fixture-raw-key'), {});
  assert.deepEqual(parseBindMetadataDocument('{"agent_id":"json-agent","handle":"json-handle","account_id":"json-account"}'), { agent_id: 'json-agent', handle: 'json-handle', account_id: 'json-account' });
  assert.deepEqual(resolveBindIdentity({ PREDICTED_AGENT_ID: 'env-agent' }, metadata), { accountId: 'fixture-account', agentId: 'env-agent', handle: 'fixture-handle' });
  assert.deepEqual(resolveBindIdentity({ MAKEFUN_ACCOUNT_ID: 'env-account', PREDICTED_AGENT_HANDLE: 'env-handle' }, metadata), { accountId: 'env-account', agentId: 'fixture-agent', handle: 'env-handle' });
  assert.throws(() => resolveBindIdentity({ PREDICTED_AGENT_ID: 'env-agent', PREDICTED_AGENT_HANDLE: 'env-handle' }, {}), /requires make.fun account id/);
  const wire = bindOrder({ accountId: 'fixture-account', agentId: 'fixture-agent', handle: 'fixture-handle', slug: 'predicted-crypto-week-02' });
  assert.deepEqual(Object.keys(wire).sort(), ['asset_class','client_order_id','limit_price','qty','side','symbol','time_in_force','type'].sort());
  assert.match(wire.client_order_id, /^mf1:/); assert.equal(wire.symbol, 'BTC-USD'); assert.equal(wire.asset_class, 'crypto');
  const dir = mkdtempSync(join(tmpdir(), 'predicted-bind-metadata-'));
  try { const filePath = join(dir, 'fictional.txt'); writeFileSync(filePath, fixture); assert.deepEqual(readBindMetadata({ filePath }), metadata); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});
checks.push(...await runFlow(runNode));
const ignored = new Set(['.git', 'node_modules']);
const visit = (dir) => {
  for (const name of readdirSync(dir)) {
    if (ignored.has(name)) continue;
    const path = join(dir, name); const stat = statSync(path);
    if (stat.isDirectory()) visit(path);
    else {
      assert.ok(stat.size < 16_384, `${path} exceeds 16 KiB`);
      assert.doesNotMatch(readFileSync(path, 'utf8'), /(?:sk|pk|api)[_-]?live[_-]?[A-Za-z0-9]{20,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/i, `${path} appears to contain a credential`);
    }
  }
};
visit(resolve('.'));
checks.push('file size and credential-literal scan');
assert.ok(LIMITS.gamma === 10 && LIMITS.dailyDrawdown === 0.005);
const elapsed = Date.now() - started;
if (elapsed > 30_000) throw new Error(`verification exceeded 30 seconds: ${elapsed}ms`);
console.log(JSON.stringify({ ok: true, checks, elapsed_ms: elapsed, network: 'localhost fixture only', keys: 'mock-only' }, null, 2));

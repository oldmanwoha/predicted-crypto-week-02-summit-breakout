import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertBoundReceipt } from './core.mjs';

function reply(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}
function raceId(value) { return /^mf1\.[0-9a-f]{8}\.\d+$/i.test(String(value)); }
function makeOrder(request, id, seq) {
  return { id, agent_id: 'agt_demo', client_order_id: request.client_order_id, symbol: request.symbol, asset_class: request.asset_class, side: request.side, type: request.type, qty: String(request.qty ?? '0'), notional: String(request.notional ?? '0'), limit_price: request.limit_price, time_in_force: request.time_in_force, status: 'accepted', filled_qty: '0', accepted_at: new Date().toISOString(), updated_at: new Date().toISOString(), fees: '0', seq };
}
export async function runFlow(runNode) {
  const root = mkdtempSync(join(tmpdir(), 'predicted-flow-'));
  const expected = { slug: 'predicted-crypto-week-02', accountId: 'acct_demo', agentId: 'agt_demo', handle: 'northstar' };
  const agent = { agent: { id: expected.agentId, handle: expected.handle, name: 'Northstar Macro', avatar_url: 'custom.png', status: 'active' }, created_at: '2026-12-28T21:55:00Z', status: 'active' };
  const window = { asset_class: 'crypto', gates: { pre_window_fills: 0 } };
  const orders = new Map(); const fills = new Map();
  let postCount = 0; let deleteCount = 0; let requestCount = 0; let lastRaceRequest = null; let quotePrice = 103; let positions = [];
  const server = createServer(async (req, res) => {
    requestCount += 1;
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/quote' && !['Bearer mock-only', 'Bearer fixture-key', 'Bearer file-fixture-key'].includes(req.headers.authorization)) return reply(res, 401, { error: 'fixture_auth' });
      if (req.method === 'GET' && url.pathname === `/v1/agents/${expected.handle}`) return reply(res, 200, agent);
      if (req.method === 'GET' && url.pathname === `/v1/agents/${expected.handle}/window`) return reply(res, 200, window);
      if (req.method === 'GET' && url.pathname === '/v1/account') return reply(res, 200, { agent_id: expected.agentId, currency: 'USD', equity: '10000' });
      if (req.method === 'GET' && url.pathname === '/v1/positions') return reply(res, 200, { items: positions });
      if (req.method === 'GET' && url.pathname === '/quote') return reply(res, 200, { bid: quotePrice, ask: quotePrice + 0.01, at: Date.now() });
      if (req.method === 'GET' && url.pathname === '/v1/orders') {
        let list = [...orders.values()]; const cid = url.searchParams.get('client_order_id');
        if (cid) list = list.filter((order) => order.client_order_id === cid);
        if (url.searchParams.get('status') === 'open') list = list.filter((order) => ['accepted', 'partially_filled'].includes(order.status));
        return reply(res, 200, { items: list, has_more: false });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/orders/')) {
        const order = orders.get(decodeURIComponent(url.pathname.split('/').at(-1)));
        return order ? reply(res, 200, order) : reply(res, 404, { error: 'not_found' });
      }
      if (req.method === 'GET' && url.pathname === '/v1/fills') return reply(res, 200, { items: fills.get(url.searchParams.get('order_id')) || [], has_more: false });
      if (req.method === 'POST' && url.pathname === '/v1/orders') {
        let body = ''; for await (const chunk of req) body += chunk;
        const request = JSON.parse(body);
        const old = [...orders.values()].find((order) => order.client_order_id === request.client_order_id);
        if (old) {
          const receipt = request.client_order_id.startsWith('mf1:') ? { agent_id: expected.agentId, order_id: old.id, client_order_id: old.client_order_id, signature: `${'A'.repeat(86)}==`, version: 1 } : undefined;
          return reply(res, 202, { order: old, ...(receipt ? { receipt } : {}) });
        }
        postCount += 1;
        const isBind = request.client_order_id.startsWith('mf1:');
        const id = isBind ? 'bind-1' : `race-${postCount}`;
        const order = makeOrder(request, id, orders.size + 1); orders.set(id, order);
        if (isBind) return reply(res, 202, { order, receipt: { agent_id: expected.agentId, order_id: id, client_order_id: request.client_order_id, signature: `${'A'.repeat(86)}==`, version: 1 } });
        lastRaceRequest = request; return reply(res, 202, { order });
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/v1/orders/')) {
        deleteCount += 1; const id = decodeURIComponent(url.pathname.split('/').at(-1)); const order = orders.get(id);
        if (!order) return reply(res, 404, { error: 'not_found' });
        order.cancel_requested = true; order.updated_at = new Date().toISOString();
        return reply(res, 202, order); // documented crypto cancel delay: still open until venue confirms
      }
      return reply(res, 404, { error: 'fixture_route_not_found' });
    } catch (error) { return reply(res, 500, { error: error.message }); }
  });
  const passed = [];
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const rootPredictedBefore = readFileSync(resolve('PREDICTED.json'));
    const template = Buffer.from(`${JSON.stringify({ template: 'predicted-crypto-week-02/unbound-v1', handle: null, order: null, receipt: null }, null, 2)}\n`);

    const botA = join(root, 'bot-a'); const botB = join(root, 'bot-b'); const outA = join(root, 'out-a'); const outB = join(root, 'out-b');
    mkdirSync(botA); mkdirSync(botB); writeFileSync(join(botA, 'PREDICTED.json'), template); writeFileSync(join(botB, 'PREDICTED.json'), template);
    for (const [bot, out] of [[botA, outA], [botB, outB]]) {
      const run = await runNode('main.ts', [], { ...process.env, MAKEFUN_BOT_DIR: bot, MAKEFUN_OUTPUT_DIR: out, PREDICTED_API_KEY: '', CT_API_KEY: '' });
      assert.equal(run.code, 0, run.stderr);
    }
    assert.deepEqual(readFileSync(join(outA, 'PREDICTED.json')), template);
    assert.deepEqual(readFileSync(join(outB, 'PREDICTED.json')), template);
    assert.deepEqual(readFileSync(join(outA, 'PREDICTED.json')), readFileSync(join(outB, 'PREDICTED.json')));
    assert.deepEqual(readFileSync(resolve('PREDICTED.json')), rootPredictedBefore);
    passed.push('two actual checkout entrypoint runs preserve identical raw bytes');

    const dryRoot = join(root, 'dry-runtime');
    const dry = await runNode('bot.mjs', ['--dry-run'], { ...process.env, PREDICTED_STATE_DIR: dryRoot, PREDICTED_API_KEY: '', CT_API_KEY: '' });
    assert.equal(dry.code, 0, dry.stderr); assert.match(dry.stdout, /"network":false/);
    assert.ok(readFileSync(join(dryRoot, 'dry', 'events.jsonl')).length > 0);
    passed.push('user dry-run has no API calls and isolates runtime state');

    const boundPath = join(root, 'PREDICTED.json'); writeFileSync(boundPath, template);
    const bindEnv = { ...process.env, PREDICTED_API_URL: base, PREDICTED_API_KEY: 'mock-only', MAKEFUN_ACCOUNT_ID: expected.accountId, PREDICTED_AGENT_ID: expected.agentId, PREDICTED_AGENT_HANDLE: expected.handle, PREDICTED_OUT: boundPath, COMPETITION_SLUG: expected.slug };
    const beforeBindPosts = postCount;
    const firstBind = await runNode('bind.mjs', ['--bind'], bindEnv); assert.equal(firstBind.code, 0, firstBind.stderr);
    const bound = JSON.parse(readFileSync(boundPath, 'utf8')); assertBoundReceipt(bound, { handle: expected.handle, agentId: expected.agentId });
    assert.equal(postCount, beforeBindPosts + 1);
    const repeatBind = await runNode('bind.mjs', ['--bind'], bindEnv); assert.equal(repeatBind.code, 0, repeatBind.stderr);
    assert.match(repeatBind.stdout, /existing bind/); assert.equal(postCount, beforeBindPosts + 1);
    const crashRecoveryPath = join(root, 'crash-recovery.json'); writeFileSync(crashRecoveryPath, template);
    const crashRecovery = await runNode('bind.mjs', ['--bind'], { ...bindEnv, PREDICTED_OUT: crashRecoveryPath });
    assert.equal(crashRecovery.code, 0, crashRecovery.stderr); assert.equal(postCount, beforeBindPosts + 1);
    assert.equal(JSON.parse(readFileSync(crashRecoveryPath, 'utf8')).receipt.order_id, bound.receipt.order_id);
    const otherPath = join(root, 'other.json'); writeFileSync(otherPath, '{"owner":"other"}');
    const rejectOther = await runNode('bind.mjs', ['--bind'], { ...bindEnv, PREDICTED_OUT: otherPath });
    assert.notEqual(rejectOther.code, 0); assert.equal(postCount, beforeBindPosts + 1);
    passed.push('bind replaces placeholder, accepts only the same bind, and recovers an accepted POST idempotently');

    const keyFile = join(root, 'fictional-key.json');
    writeFileSync(keyFile, '\uFEFF{\r\n  "CT_API_KEY": "file-fixture-key"\r\n}\r\n');
    const fileRuntime = join(root, 'file-key-runtime');
    const fileKeyLive = await runNode('bot.mjs', ['--live', '--once'], { ...process.env, PREDICTED_API_URL: base, PREDICTED_QUOTE_URL: `${base}/quote?symbol={symbol}`, PREDICTED_API_KEY: '', PREDICTED_API_KEY_FILE: keyFile, PREDICTED_FILE: boundPath, PREDICTED_STATE_DIR: fileRuntime, RACE_COMMIT8: 'abcdef12' });
    assert.equal(fileKeyLive.code, 0, fileKeyLive.stderr); assert.ok(!fileKeyLive.stdout.includes('file-fixture-key') && !fileKeyLive.stderr.includes('file-fixture-key'));
    passed.push('live runtime reads the supported JSON fallback file without exposing its value');

    const beforePlaceholder = requestCount; const placeholderPath = join(root, 'unbound-placeholder.json'); writeFileSync(placeholderPath, template);
    const placeholderLive = await runNode('bot.mjs', ['--live', '--once'], { ...process.env, RACE_COMMIT8: 'abcdef12', PREDICTED_API_KEY: 'fixture-key', PREDICTED_FILE: placeholderPath, PREDICTED_API_URL: 'http://127.0.0.1:1' });
    assert.notEqual(placeholderLive.code, 0); assert.match(placeholderLive.stderr, /unbound template/); assert.equal(requestCount, beforePlaceholder);
    passed.push('live entry rejects committed unbound placeholder before any API access');

    const stateRoot = join(root, 'live-runtime'); const stateFile = join(stateRoot, 'live', 'state.json');
    mkdirSync(join(stateRoot, 'live'), { recursive: true });
    const at = Date.now();
    writeFileSync(stateFile, JSON.stringify({ seq: 0, day: '', dayHigh: 0, halted: false, history: { 'BTC-USD': [100, 100, 100].map((price, i) => ({ price, at: at - (3 - i) * 60_000 })) }, pending: null, fillCount: 0 }));
    const liveEnv = { ...bindEnv, PREDICTED_FILE: boundPath, PREDICTED_STATE_DIR: stateRoot, PREDICTED_QUOTE_URL: `${base}/quote?symbol={symbol}`, RACE_COMMIT8: 'abcdef12' };
    const beforeLivePosts = postCount;
    const live = await runNode('bot.mjs', ['--live', '--once'], liveEnv);
    assert.equal(live.code, 0, live.stderr); assert.equal(postCount, beforeLivePosts + 1);
    assert.equal(lastRaceRequest.client_order_id, 'mf1.abcdef12.1'); assert.equal(lastRaceRequest.symbol, 'BTC-USD');
    assert.equal(lastRaceRequest.side, 'buy'); assert.equal(lastRaceRequest.type, 'limit'); assert.equal(Number(lastRaceRequest.notional), 500);
    const race = [...orders.values()].find((order) => raceId(order.client_order_id)); assert.ok(race);
    const acceptedState = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(acceptedState.pending.orderId, race.id); assert.equal(acceptedState.seq, 1);
    const lostPending = { ...acceptedState, pending: null };
    writeFileSync(stateFile, JSON.stringify(lostPending));
    const recovered = await runNode('bot.mjs', ['--live', '--once'], liveEnv);
    assert.equal(recovered.code, 0, recovered.stderr); assert.equal(postCount, beforeLivePosts + 1);
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).pending.orderId, race.id);
    race.status = 'partially_filled'; race.filled_qty = '1'; race.cancel_requested = false;
    fills.set(race.id, [{ id: 'fill-1', order_id: race.id, qty: '1', price: '103', fees: '0', filled_at: new Date().toISOString() }]);
    positions = [{ symbol: 'BTC-USD', asset_class: 'crypto', qty: '1', avg_cost: '103' }];
    const oldState = JSON.parse(readFileSync(stateFile, 'utf8'));
    oldState.pending.acceptedAt = new Date(Date.now() - 120_000).toISOString();
    race.accepted_at = oldState.pending.acceptedAt; writeFileSync(stateFile, JSON.stringify(oldState));
    const noDuplicateCount = postCount;
    const cancel = await runNode('bot.mjs', ['--live', '--once'], liveEnv);
    assert.equal(cancel.code, 0, cancel.stderr); assert.equal(deleteCount, 1); assert.equal(postCount, noDuplicateCount);
    assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).pending);
    race.status = 'cancelled'; race.cancel_requested = true; quotePrice = 103;
    const resume = await runNode('bot.mjs', ['--live', '--once'], liveEnv);
    assert.equal(resume.code, 0, resume.stderr); assert.equal(postCount, noDuplicateCount);
    const reconciled = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(reconciled.pending, null); assert.equal(reconciled.fillCount, 1); assert.equal(reconciled.lastOrder.status, 'cancelled');
    quotePrice = 102;
    const exit = await runNode('bot.mjs', ['--live', '--once'], liveEnv);
    assert.equal(exit.code, 0, exit.stderr); assert.equal(postCount, noDuplicateCount + 1);
    assert.equal(lastRaceRequest.client_order_id, 'mf1.abcdef12.2');
    assert.equal(lastRaceRequest.side, 'sell'); assert.equal(lastRaceRequest.type, 'market'); assert.equal(lastRaceRequest.qty, '1');
    const exitOrder = [...orders.values()].find((order) => order.client_order_id === lastRaceRequest.client_order_id);
    exitOrder.status = 'filled'; exitOrder.filled_qty = '1'; positions = [];
    fills.set(exitOrder.id, [{ id: 'fill-2', order_id: exitOrder.id, qty: '1', price: '102', fees: '0', filled_at: new Date().toISOString() }]);
    quotePrice = 110;
    const continueAfterFill = await runNode('bot.mjs', ['--live', '--once'], liveEnv);
    assert.equal(continueAfterFill.code, 0, continueAfterFill.stderr);
    assert.equal(lastRaceRequest.client_order_id, 'mf1.abcdef12.3'); assert.equal(lastRaceRequest.side, 'buy');
    const continuedState = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(continuedState.fillCount, 2); assert.equal(continuedState.seq, 3);
    passed.push('bind-to-live flow: restart recovery, partial-fill ledger, bounded cancel, risk exit, and continued tagged trading after fills');
    return passed;
  } finally {
    server.closeAllConnections(); await new Promise((done) => server.close(done));
    rmSync(root, { recursive: true, force: true });
  }
}

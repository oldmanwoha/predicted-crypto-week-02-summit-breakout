import { appendFileSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertBoundReceipt, decide, nextOrder, LIMITS } from './core.mjs';
import { readPredictedApiKey } from './secrets.mjs';

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const COMMIT8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
const LIVE = process.argv.includes('--live');
const DRY = process.argv.includes('--dry-run');
const ONCE = process.argv.includes('--once') || DRY;
const STATE_ROOT = process.env.PREDICTED_STATE_DIR || join(homedir(), 'predicted-crypto-week-02-runtime');
const MAX_CANCEL_RETRY_MS = 10_000;

function loadState(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return { seq: 0, day: '', dayHigh: 0, halted: false, history: {}, pending: null, fillCount: 0 }; throw err; }
}
function saveState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}
function logEvent(file, event) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, { mode: 0o600 });
}
async function api(path, key, init = {}) {
  const response = await fetch(`${API}${path}`, { ...init, signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(init.headers || {}) } });
  const text = await response.text();
  if (!response.ok) {
    const error = new Error(`predicted.gg ${path} returned HTTP ${response.status}`);
    error.status = response.status;
    error.body = text.slice(0, 500);
    throw error;
  }
  return text ? JSON.parse(text) : {};
}
async function quoteFor(symbol) {
  const custom = process.env.PREDICTED_QUOTE_URL?.trim();
  if (custom) {
    const url = custom.replaceAll('{symbol}', encodeURIComponent(symbol));
    const response = await fetch(url, { signal: AbortSignal.timeout(8_000), headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`quote source HTTP ${response.status}`);
    const data = await response.json();
    const at = typeof data.at === 'string' ? Date.parse(data.at) : Number(data.at);
    return { bid: Number(data.bid), ask: Number(data.ask), at };
  }
  const pair = symbol.replace('-', '/');
  const response = await fetch(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${encodeURIComponent(pair)}`, { signal: AbortSignal.timeout(8_000), headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`price source HTTP ${response.status}`);
  const data = await response.json();
  const ticker = data.result?.[pair];
  const bid = Number(ticker?.b?.[0]); const ask = Number(ticker?.a?.[0]);
  if (!(bid > 0 && ask >= bid)) throw new Error('price source returned no valid two-sided quote');
  return { bid, ask, at: Date.now() };
}
function momentum(history, price, now) {
  const values = (Array.isArray(history) ? history : []).filter((x) => now - x.at <= 15 * 60_000).slice(-15);
  values.push({ price, at: now });
  if (values.length < 4) return { direction: 'flat', history: values };
  const short = values.slice(-3).reduce((a, x) => a + x.price, 0) / 3;
  const long = values.reduce((a, x) => a + x.price, 0) / values.length;
  const edgeBps = ((short / long) - 1) * 10_000;
  return { direction: edgeBps >= LIMITS.minEdgeBps ? 'up' : 'flat', edgeBps, history: values };
}
async function listPages(path, key) {
  const all = [];
  let cursor = '';
  for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
    const separator = path.includes('?') ? '&' : '?';
    const doc = await api(`${path}${separator}limit=500${cursor ? `&after=${cursor}` : ''}`, key);
    if (!Array.isArray(doc.items)) throw new Error('predicted.gg list response omitted items');
    all.push(...doc.items);
    if (!doc.has_more) return all;
    if (!Number.isSafeInteger(Number(doc.next_cursor))) throw new Error('predicted.gg pagination omitted next_cursor');
    cursor = String(doc.next_cursor);
  }
  throw new Error('predicted.gg list exceeded the 20-page safety bound');
}
async function ordersForTag(clientOrderId, key) {
  const page = await api(`/v1/orders?client_order_id=${encodeURIComponent(clientOrderId)}&status=all&limit=1`, key);
  return Array.isArray(page.items) ? page.items : [];
}
async function fillsForOrder(orderId, key) {
  return listPages(`/v1/fills?order_id=${encodeURIComponent(orderId)}`, key);
}
function quantitiesAgree(fills, order) {
  const sum = fills.reduce((total, fill) => total + Number(fill.qty), 0);
  const expected = Number(order.filled_qty ?? 0);
  return Number.isFinite(sum) && Number.isFinite(expected) && Math.abs(sum - expected) <= 1e-8 * Math.max(1, Math.abs(expected));
}
function isBindingOrder(order) { return /^mf1:[a-z2-7]{40}$/.test(String(order.client_order_id)); }
function isRaceOrder(order) { return /^mf1\.[0-9a-f]{8}\.\d+$/i.test(String(order.client_order_id)); }
function finalStatus(status) { return ['filled', 'cancelled', 'rejected', 'expired'].includes(status); }
function activeOrder(order) { return ['accepted', 'partially_filled'].includes(order.status); }
async function submitPending(key, state, stateFile, logFile) {
  const pending = state.pending;
  if (!pending || pending.stage !== 'submitting') return state;
  try {
    const accepted = await api('/v1/orders', key, { method: 'POST', body: JSON.stringify(pending.request) });
    if (!accepted.order?.id || accepted.order.client_order_id !== pending.client_order_id) throw new Error('order response did not match submitted idempotency key');
    state.pending = { ...pending, stage: 'active', orderId: accepted.order.id, status: accepted.order.status, acceptedAt: accepted.order.accepted_at, filledQty: accepted.order.filled_qty ?? '0', cancelRequestedAt: null };
    logEvent(logFile, { kind: 'order_accepted', client_order_id: pending.client_order_id, order_id: accepted.order.id, status: accepted.order.status });
    saveState(stateFile, state);
  } catch (error) {
    if (error.status === 422) {
      logEvent(logFile, { kind: 'order_refused', client_order_id: pending.client_order_id, http_status: 422 });
      state.pending = null;
      saveState(stateFile, state);
    } else {
      logEvent(logFile, { kind: 'order_submit_ambiguous', client_order_id: pending.client_order_id, http_status: error.status || 0 });
      saveState(stateFile, state);
    }
  }
  return state;
}
async function reconcilePending(key, state, stateFile, logFile, now) {
  const pending = state.pending;
  if (!pending) return true;
  if (pending.stage === 'submitting') {
    await submitPending(key, state, stateFile, logFile);
    return false;
  }
  const matches = await ordersForTag(pending.client_order_id, key);
  const listed = matches.find((item) => item.id === pending.orderId);
  if (!listed) {
    logEvent(logFile, { kind: 'order_reconcile_wait', client_order_id: pending.client_order_id, reason: 'order not visible yet' });
    return false;
  }
  const order = await api(`/v1/orders/${encodeURIComponent(listed.id)}`, key);
  if (order.id !== listed.id || order.client_order_id !== pending.client_order_id) throw new Error('direct order lookup did not match the local tag');
  const fills = await fillsForOrder(order.id, key);
  if (!fills.every((fill) => fill.order_id === order.id) || !quantitiesAgree(fills, order)) {
    logEvent(logFile, { kind: 'order_reconcile_wait', client_order_id: pending.client_order_id, reason: 'order filled_qty and fill ledger do not agree' });
    return false;
  }
  state.pending = { ...pending, status: order.status, filledQty: order.filled_qty, fillIds: fills.map((fill) => fill.id) };
  if (finalStatus(order.status)) {
    state.fillCount = Number(state.fillCount || 0) + fills.length;
    state.lastOrder = { id: order.id, status: order.status, filledQty: order.filled_qty, fillIds: fills.map((fill) => fill.id), updatedAt: order.updated_at };
    state.pending = null;
    logEvent(logFile, { kind: 'order_reconciled', order_id: order.id, status: order.status, fills: fills.length, filled_qty: order.filled_qty });
    saveState(stateFile, state);
    return true;
  }
  const acceptedAt = Date.parse(order.accepted_at || pending.acceptedAt || pending.since);
  const lastCancelAt = Date.parse(pending.cancelRequestedAt || '1970-01-01T00:00:00Z');
  if (activeOrder(order) && Number.isFinite(acceptedAt) && now - acceptedAt >= LIMITS.maxOpenOrderAgeMs && now - lastCancelAt >= MAX_CANCEL_RETRY_MS) {
    state.pending = { ...state.pending, cancelRequestedAt: new Date(now).toISOString() };
    saveState(stateFile, state);
    try {
      const cancelled = await api(`/v1/orders/${encodeURIComponent(order.id)}`, key, { method: 'DELETE' });
      logEvent(logFile, { kind: 'cancel_requested', order_id: order.id, status: cancelled.status, filled_qty: cancelled.filled_qty ?? order.filled_qty });
      if (finalStatus(cancelled.status) && quantitiesAgree(fills, cancelled)) {
        state.fillCount = Number(state.fillCount || 0) + fills.length;
        state.lastOrder = { id: cancelled.id, status: cancelled.status, filledQty: cancelled.filled_qty, fillIds: fills.map((fill) => fill.id), updatedAt: cancelled.updated_at };
        state.pending = null;
        saveState(stateFile, state);
        return true;
      }
    } catch (error) {
      logEvent(logFile, { kind: 'cancel_retry_pending', order_id: order.id, http_status: error.status || 0 });
    }
  }
  saveState(stateFile, state);
  return false;
}
async function discoverOpenOrder(key, state, stateFile, logFile) {
  if (state.pending) return;
  const open = await listPages('/v1/orders?status=open', key);
  const nonBind = open.filter((order) => !isBindingOrder(order));
  if (!nonBind.length) return;
  if (nonBind.length === 1 && isRaceOrder(nonBind[0])) {
    const order = nonBind[0];
    state.pending = { stage: 'active', client_order_id: order.client_order_id, orderId: order.id, symbol: order.symbol, since: order.accepted_at, acceptedAt: order.accepted_at, status: order.status, filledQty: order.filled_qty ?? '0', cancelRequestedAt: order.cancel_requested ? new Date().toISOString() : null, request: null };
    logEvent(logFile, { kind: 'adopt_open_order_after_restart', order_id: order.id, client_order_id: order.client_order_id });
    saveState(stateFile, state);
    return;
  }
  throw new Error('untracked or multiple open orders exist; refusing new orders until owner reconciliation');
}
async function cycle(key, state, stateFile, logFile, expectedAgentId) {
  const [account, positions] = await Promise.all([api('/v1/account', key), api('/v1/positions', key)]);
  if (!account || typeof account !== 'object' || account.agent_id !== expectedAgentId || account.currency !== 'USD' || !Array.isArray(positions?.items)) throw new Error('account or positions response schema/identity mismatch');
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable or non-positive');
  const posItems = positions.items;
  for (const item of posItems) {
    if (!item || typeof item.symbol !== 'string' || item.asset_class !== 'crypto' || item.qty === undefined || item.avg_cost === undefined || !Number.isFinite(Number(item.qty)) || !Number.isFinite(Number(item.avg_cost))) throw new Error('position response schema is incomplete or unsupported');
  }
  const held = posItems.filter((p) => Number(p.qty) !== 0);
  if (held.some((p) => !['BTC-USD', 'ETH-USD'].includes(p.symbol) || Number(p.qty) < 0)) throw new Error('unsupported or short live position found; refusing to trade');
  if (held.length > LIMITS.maxOpenPositions) throw new Error('more than one position found; refusing to add risk');
  let working = { ...state };
  const resolved = await reconcilePending(key, working, stateFile, logFile, Date.now());
  if (!resolved) return working;
  await discoverOpenOrder(key, working, stateFile, logFile);
  if (working.pending) {
    const done = await reconcilePending(key, working, stateFile, logFile, Date.now());
    if (!done) return working;
  }
  for (const symbol of ['BTC-USD', 'ETH-USD']) {
    let quote;
    try { quote = await quoteFor(symbol); }
    catch (error) { logEvent(logFile, { kind: 'quote_skip', symbol, reason: error.message }); continue; }
    const now = Date.now();
    const oldHistory = working.history?.[symbol] ?? [];
    const signal = momentum(oldHistory, (quote.bid + quote.ask) / 2, now);
    working.history = { ...(working.history || {}), [symbol]: signal.history };
    const position = posItems.find((p) => p.symbol === symbol) || { qty: '0' };
    const choice = decide({ symbol, quote, now, equity, position, state: working, signal });
    working = choice.state || working;
    logEvent(logFile, { kind: 'decision', symbol, action: choice.action, reason: choice.reason || choice.side || '' });
    if (choice.action !== 'order') continue;
    const tag = nextOrder(working, COMMIT8);
    working.seq = tag.seq;
    const order = { client_order_id: tag.client_order_id, symbol: choice.symbol, asset_class: choice.asset_class, side: choice.side, type: choice.type, time_in_force: choice.time_in_force, ...(choice.limit_price ? { limit_price: choice.limit_price } : {}), ...(choice.qty ? { qty: choice.qty } : { notional: choice.notional }) };
    working.pending = { stage: 'submitting', client_order_id: tag.client_order_id, symbol, since: new Date().toISOString(), request: order, orderId: null, acceptedAt: null, cancelRequestedAt: null };
    saveState(stateFile, working);
    await submitPending(key, working, stateFile, logFile);
    break;
  }
  saveState(stateFile, working);
  return working;
}
async function main() {
  if (!LIVE && !DRY) throw new Error('safe default: choose --dry-run or explicitly opt in with --live');
  if (LIVE && DRY) throw new Error('choose either --dry-run or --live');
  if (LIVE && !/^[0-9a-f]{8}$/.test(COMMIT8 || '')) throw new Error('live mode requires RACE_COMMIT8 from the submitted commit');
  const mode = LIVE ? 'live' : 'dry';
  const stateFile = join(STATE_ROOT, mode, 'state.json');
  const logFile = join(STATE_ROOT, mode, 'events.jsonl');
  let state = loadState(stateFile);
  if (DRY) {
    logEvent(logFile, { kind: 'dry-run', result: 'no network, no orders, no keys read' });
    console.log(JSON.stringify({ mode, network: false, orders: false, risk: LIMITS }));
    return;
  }
  const predictedFile = resolve(process.env.PREDICTED_FILE || 'PREDICTED.json');
  const bound = assertBoundReceipt(JSON.parse(readFileSync(predictedFile, 'utf8')), { handle: process.env.PREDICTED_AGENT_HANDLE, agentId: process.env.PREDICTED_AGENT_ID });
  if (bound.receipt.agent_id !== bound.order.agent_id && bound.order.agent_id) throw new Error('PREDICTED.json order and receipt agent ids differ');
  let key;
  try { key = readPredictedApiKey({ filePath: process.env.PREDICTED_API_KEY_FILE || 'C:\\Users\\oldman\\orca\\projects\\Home\\predicted-crypto-week-02.key' }); }
  catch { throw new Error('live mode requires a valid PREDICTED_API_KEY or supported format in the external key file'); }
  do {
    state = await cycle(key, state, stateFile, logFile, bound.receipt.agent_id);
    if (ONCE) break;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 60_000));
  } while (true);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}

import { createHash } from 'node:crypto';

export const ALLOWED = new Set(['BTC-USD', 'ETH-USD']);
export const LIMITS = Object.freeze({
  gamma: 10, maxPositionFraction: 0.05, maxOrderFraction: 0.05,
  dailyDrawdown: 0.005, stopLoss: 0.005, takeProfit: 0.004,
  maxQuoteAgeMs: 20_000, maxSpreadBps: 8, minEdgeBps: 20, costReserveBps: 8,
  minOrderUsd: 5, maxOpenPositions: 1, maxOpenOrderAgeMs: 90_000,
});

export function base32(bytes) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let out = '', buffer = 0, bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += alphabet[(buffer >>> bits) & 31]; }
  }
  if (bits) out += alphabet[(buffer << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256').update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`).digest();
  return `mf1:${base32(digest).slice(0, 40)}`;
}

export function bindOrder({ slug, accountId, agentId }) {
  if (!slug || !accountId || !agentId) throw new Error('slug, make.fun account id, and predicted.gg agent id are required');
  return { client_order_id: bindNonce(slug, accountId, agentId), symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc' };
}

export function preflightAgent(profile, window, expected) {
  if (!profile || typeof profile !== 'object' || !profile.agent || typeof profile.agent !== 'object') throw new Error('agent profile unavailable');
  const agent = profile.agent;
  if (agent.id !== expected.agentId || agent.handle !== expected.handle) throw new Error('agent identity mismatch');
  if (profile.status !== undefined && profile.status !== agent.status) throw new Error('agent profile status fields conflict');
  if (!agent.avatar_url) throw new Error('custom avatar is required');
  const name = String(agent.name ?? agent.display_name ?? '').trim();
  if (!name || name.length > 40 || /^(test|bot\d*|agent-\d+)$/i.test(name)) throw new Error('logical custom display name is required');
  if (typeof profile.created_at !== 'string' || (agent.created_at !== undefined && agent.created_at !== profile.created_at)) throw new Error('agent creation timestamps missing or conflicting');
  const created = Date.parse(profile.created_at);
  if (!Number.isFinite(created) || created < Date.parse('2026-12-28T21:54:00Z')) throw new Error('agent created before competition opening');
  if (!window || window.asset_class !== 'crypto') throw new Error('window asset_class must be crypto');
  if (!Number.isInteger(window.gates?.pre_window_fills) || window.gates.pre_window_fills !== 0) throw new Error('pre_window_fills must be zero');
  if (expected.slug !== 'predicted-crypto-week-02') throw new Error('competition slug mismatch');
  return true;
}

export function isBindTemplate(value) {
  return value?.template === 'predicted-crypto-week-02/unbound-v1' && value.handle === null && value.order === null && value.receipt === null;
}

export function assertBoundReceipt(value, expected = {}) {
  if (isBindTemplate(value)) throw new Error('PREDICTED.json is an unbound template; complete the owner-authorized bind first');
  if (!value || typeof value !== 'object' || typeof value.handle !== 'string' || !value.handle || !value.order || !value.receipt) throw new Error('PREDICTED.json is not a complete bind receipt');
  const order = value.order; const receipt = value.receipt;
  if (expected.handle && value.handle !== expected.handle) throw new Error('PREDICTED.json handle does not match PREDICTED_AGENT_HANDLE');
  if (expected.agentId && receipt.agent_id !== expected.agentId) throw new Error('PREDICTED.json agent id does not match PREDICTED_AGENT_ID');
  if (!/^mf1:[a-z2-7]{40}$/.test(String(order.client_order_id)) || receipt.client_order_id !== order.client_order_id) throw new Error('PREDICTED.json has no valid deterministic bind nonce');
  if (order.symbol !== 'BTC-USD' || order.asset_class !== 'crypto' || order.side !== 'buy' || order.type !== 'limit' || String(order.qty) !== '0.0001' || String(order.limit_price) !== '1' || order.time_in_force !== 'gtc') throw new Error('PREDICTED.json bind order is not the official BTC-USD GTC bind order');
  if (receipt.order_id !== order.id || !receipt.agent_id || order.agent_id !== receipt.agent_id || !/^[A-Za-z0-9+/]{86}==$/.test(String(receipt.signature || ''))) throw new Error('PREDICTED.json is missing matching signed receipt fields');
  return value;
}

export function freshQuote(q, now) {
  if (!q || !Number.isFinite(q.bid) || !Number.isFinite(q.ask) || q.bid <= 0 || q.ask < q.bid) return false;
  if (!Number.isFinite(q.at) || now - q.at < -1_000 || now - q.at > LIMITS.maxQuoteAgeMs) return false;
  return ((q.ask - q.bid) / ((q.ask + q.bid) / 2)) * 10_000 <= LIMITS.maxSpreadBps;
}

export function ensureDay(state, day, equity) {
  if (state.day !== day) return { ...state, day, dayHigh: equity, halted: false };
  return { ...state, dayHigh: Math.max(Number(state.dayHigh ?? equity), equity) };
}

export function decide({ symbol, quote, now, equity, position, state, signal }) {
  if (!ALLOWED.has(symbol)) return { action: 'skip', reason: 'non-crypto or unsupported symbol' };
  const day = new Date(now).toISOString().slice(0, 10);
  const next = ensureDay(state, day, equity);
  if (!freshQuote(quote, now)) return { action: 'skip', reason: 'missing, stale, crossed, or wide quote', state: next };
  const mid = (quote.bid + quote.ask) / 2;
  const qty = Number(position?.qty ?? 0);
  const entry = Number(position?.avg_entry_price ?? position?.entry_price ?? position?.avg_cost ?? 0);
  const pnl = qty > 0 && entry > 0 ? mid / entry - 1 : 0;
  let side = '';
  let reason = '';
  let type = 'limit';
  if (qty > 0 && pnl <= -LIMITS.stopLoss) { side = 'sell'; reason = 'stop_loss'; type = 'market'; }
  else if (qty > 0 && pnl >= LIMITS.takeProfit) { side = 'sell'; reason = 'take_profit'; }
  else if (qty === 0 && signal?.direction === 'up') side = 'buy';
  if (qty > 0 && side === 'sell') return makeOrder(side, symbol, position, quote, next, reason, type);
  if (equity <= 0) return { action: 'halt', reason: 'non-positive equity', state: { ...next, halted: true } };
  if (equity <= next.dayHigh * (1 - LIMITS.dailyDrawdown)) return { action: 'halt', reason: 'daily high-water drawdown limit', state: { ...next, halted: true } };
  if (next.halted) return { action: 'skip', reason: 'daily lock active', state: next };
  if (next.pending) return { action: 'skip', reason: 'unresolved order is locked', state: next };
  if (!side) return { action: 'hold', reason: 'no qualified edge', state: next };
  const spreadBps = ((quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2)) * 10_000;
  if (side === 'buy' && Number(signal?.edgeBps ?? 0) < spreadBps + LIMITS.costReserveBps) {
    // A forecast must clear the observed spread and an explicit fee/slippage reserve.
    return { action: 'skip', reason: 'estimated edge does not cover execution costs', state: next };
  }
  return makeOrder(side, symbol, position, quote, next, reason, type, equity);
}

function makeOrder(side, symbol, position, quote, state, reason = '', type = 'limit', equity = 0) {
  const qty = Number(position?.qty ?? 0);
  const notional = side === 'buy' ? Math.min(equity * LIMITS.maxOrderFraction, equity * LIMITS.maxPositionFraction) : 0;
  if (side === 'buy' && notional < LIMITS.minOrderUsd) return { action: 'skip', reason: 'equity below minimum order size', state };
  if (side === 'sell' && qty <= 0) return { action: 'hold', reason: 'no position to exit', state };
  const price = side === 'buy' ? quote.bid : quote.ask;
  return { action: 'order', reason, side, symbol, asset_class: 'crypto', type, time_in_force: 'gtc', ...(type === 'limit' ? { limit_price: String(price) } : {}), ...(side === 'buy' ? { notional: notional.toFixed(2) } : { qty: String(position.qty) }), state };
}

export function taggedId(commit8, seq) {
  if (!/^[0-9a-f]{8}$/i.test(commit8) || !Number.isSafeInteger(seq) || seq < 1) throw new Error('valid commit8 and positive order sequence required');
  return `mf1.${commit8.toLowerCase()}.${seq}`;
}

export function nextOrder(state, commit8) {
  const seq = Math.max(0, Number(state.seq) || 0) + 1;
  return { seq, client_order_id: taggedId(commit8, seq) };
}

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertBoundReceipt, bindOrder, isBindTemplate, preflightAgent } from './core.mjs';
import { readBindMetadata, readPredictedApiKey } from './secrets.mjs';

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
async function request(path, key, init = {}) {
  const response = await fetch(`${API}${path}`, { ...init, signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(init.headers || {}) } });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${path}`);
  return response.json();
}
export function verifyReceipt(payload, expectedOrder, handle, agentId) {
  if (payload?.handle !== handle || !payload.order || !payload.receipt?.signature || !/^[A-Za-z0-9+/]{86}==$/.test(payload.receipt.signature) || !payload.receipt.agent_id || payload.receipt.order_id !== payload.order.id || payload.receipt.client_order_id !== expectedOrder.client_order_id) throw new Error('server response is missing matching handle, order, or signed receipt');
  if (!agentId || payload.receipt.agent_id !== agentId || payload.order.agent_id !== agentId) throw new Error('server response agent identity mismatch');
  for (const field of ['client_order_id', 'symbol', 'asset_class', 'side', 'type', 'qty', 'limit_price', 'time_in_force']) {
    if (String(payload.order[field]) !== String(expectedOrder[field])) throw new Error(`server order receipt mismatch: ${field}`);
  }
  return true;
}
function readExisting(out) {
  if (!existsSync(out)) throw new Error(`refusing bind because ${out} is missing; restore the tracked unbound template first`);
  try { return JSON.parse(readFileSync(out, 'utf8')); }
  catch { throw new Error(`refusing bind because ${out} is not valid JSON`); }
}
function verifySavedOrder(page, saved, expectedOrder, agentId) {
  const order = page?.items?.find((item) => item.id === saved.order.id);
  if (!order || order.agent_id !== agentId || order.client_order_id !== expectedOrder.client_order_id) throw new Error('existing bind is not present for this predicted.gg agent; refusing to overwrite or repeat it');
  for (const field of ['symbol', 'asset_class', 'side', 'type', 'qty', 'limit_price', 'time_in_force']) {
    if (String(order[field]) !== String(expectedOrder[field])) throw new Error(`existing server bind mismatch: ${field}`);
  }
}
function writeBoundReceipt(out, payload) {
  const temp = `${out}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temp, out);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}
export function resolveBindIdentity(env = process.env, metadata = {}) {
  const pick = (envName, fileName) => (typeof env[envName] === 'string' && env[envName].trim()) ? env[envName].trim() : metadata[fileName];
  const identity = { accountId: pick('MAKEFUN_ACCOUNT_ID', 'account_id'), agentId: pick('PREDICTED_AGENT_ID', 'agent_id'), handle: pick('PREDICTED_AGENT_HANDLE', 'handle') };
  if (!identity.accountId || !identity.agentId || !identity.handle) throw new Error('bind requires make.fun account id, predicted.gg agent id, and agent handle');
  return identity;
}
async function bind() {
  const missingMetadata = !process.env.MAKEFUN_ACCOUNT_ID?.trim() || !process.env.PREDICTED_AGENT_ID?.trim() || !process.env.PREDICTED_AGENT_HANDLE?.trim();
  let metadata = {};
  if (missingMetadata) {
    try { metadata = readBindMetadata({ filePath: process.env.PREDICTED_API_KEY_FILE || 'C:\\Users\\oldman\\orca\\projects\\Home\\predicted-crypto-week-02.key' }); }
    catch { throw new Error('bind metadata in the external key file is unreadable or malformed'); }
  }
  const { accountId, agentId, handle } = resolveBindIdentity(process.env, metadata);
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-crypto-week-02';
  const expected = { accountId, agentId, handle, slug };
  const order = bindOrder(expected);
  const out = resolve(process.env.PREDICTED_OUT || 'PREDICTED.json');
  const existing = readExisting(out);
  const isTemplate = isBindTemplate(existing);
  if (!isTemplate) {
    assertBoundReceipt(existing, { handle, agentId });
    if (existing.order.client_order_id !== order.client_order_id) throw new Error('PREDICTED.json contains a different binding; refusing to replace it');
    verifyReceipt(existing, order, handle, agentId);
  }
  let key;
  try { key = readPredictedApiKey({ filePath: process.env.PREDICTED_API_KEY_FILE || 'C:\\Users\\oldman\\orca\\projects\\Home\\predicted-crypto-week-02.key' }); }
  catch { throw new Error('bind requires a valid PREDICTED_API_KEY or supported format in the external key file'); }
  const agent = await request(`/v1/agents/${encodeURIComponent(handle)}`, key);
  const from = '2026-12-28T21:54:00Z';
  const to = new Date().toISOString();
  const window = await request(`/v1/agents/${encodeURIComponent(handle)}/window?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&class=crypto`, key);
  preflightAgent(agent, window, expected);
  if (!isTemplate) {
    const page = await request(`/v1/orders?client_order_id=${encodeURIComponent(order.client_order_id)}&status=all&limit=1`, key);
    verifySavedOrder(page, existing, order, agentId);
    console.log(`Verified existing bind for @${handle}; no new order or file write`);
    return;
  }
  const accepted = await request('/v1/orders', key, { method: 'POST', body: JSON.stringify(order) });
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  verifyReceipt(payload, order, handle, agentId);
  writeBoundReceipt(out, payload);
  console.log(`Verified bind receipt for @${handle}; wrote ${out}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv.includes('--bind')) { console.error('No action taken. Use --bind only after explicit owner approval.'); process.exitCode = 2; }
  else bind().catch((error) => { console.error(error.message); process.exitCode = 1; });
}

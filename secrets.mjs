import { readFileSync } from 'node:fs';

const ENV_FIELDS = new Set(['PREDICTED_API_KEY', 'CT_API_KEY']);
const JSON_FIELDS = new Set(['PREDICTED_API_KEY', 'CT_API_KEY', 'api_key', 'apiKey']);
const BIND_FIELDS = new Set(['agent_id', 'handle', 'account_id']);

function fail() {
  throw new Error('API key source is empty, ambiguous, unreadable, or malformed');
}

function token(value) {
  if (typeof value !== 'string') fail();
  let clean = value.replace(/^\uFEFF/, '').trim();
  if (clean.startsWith('"') || clean.startsWith("'")) {
    const quote = clean[0];
    if (!clean.endsWith(quote) || clean.length < 3) fail();
    clean = clean.slice(1, -1);
  }
  if (!clean || clean.length > 4096 || /[\r\n\t\0]/.test(clean) || /\s/.test(clean)) fail();
  return clean;
}

function fromObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  const fields = Object.keys(value).filter((name) => JSON_FIELDS.has(name));
  if (fields.length !== 1) fail();
  return token(value[fields[0]]);
}

function fromAssignments(lines) {
  const values = [];
  for (const line of lines) {
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) fail();
    if (!ENV_FIELDS.has(match[1])) continue;
    values.push(match[2]);
  }
  if (values.length !== 1) fail();
  return token(values[0]);
}

export function parseApiKeyDocument(text) {
  if (typeof text !== 'string') fail();
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!clean) fail();
  if (clean.startsWith('{')) {
    let value;
    try { value = JSON.parse(clean); } catch { fail(); }
    return fromObject(value);
  }
  const lines = clean.split('\n').map((line) => line.trim());
  if (lines.length > 1) return fromAssignments(lines);
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(lines[0]);
  if (assignment) {
    if (ENV_FIELDS.has(assignment[1])) return token(assignment[2]);
    if (/^[A-Za-z0-9._~-]{16,4096}={1,2}$/.test(lines[0])) return token(lines[0]);
    fail();
  }
  return token(lines[0]);
}

export function parseBindMetadataDocument(text) {
  if (typeof text !== 'string') fail();
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!clean) fail();
  let entries;
  if (clean.startsWith('{')) {
    let object;
    try { object = JSON.parse(clean); } catch { fail(); }
    if (!object || typeof object !== 'object' || Array.isArray(object)) fail();
    entries = Object.entries(object).filter(([name]) => BIND_FIELDS.has(name));
  } else {
    const lines = clean.split('\n').map((line) => line.trim());
    if (lines.length === 1) {
      const single = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(lines[0]);
      if (!single || !BIND_FIELDS.has(single[1])) return {};
    }
    entries = [];
    for (const line of lines) {
      if (!line || line.startsWith('#')) continue;
      const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!match) fail();
      if (BIND_FIELDS.has(match[1])) entries.push([match[1], match[2]]);
    }
  }
  const result = {};
  for (const [name, value] of entries) {
    if (Object.hasOwn(result, name) || typeof value !== 'string') fail();
    const normalized = value.trim();
    if (!normalized || normalized.length > 256 || /[\r\n\0]/.test(normalized)) fail();
    result[name] = normalized;
  }
  return result;
}

export function readBindMetadata({ filePath, readFile = readFileSync } = {}) {
  if (typeof filePath !== 'string' || !filePath) fail();
  try { return parseBindMetadataDocument(readFile(filePath, 'utf8')); } catch { fail(); }
}

export function readPredictedApiKey({ envValue = process.env.PREDICTED_API_KEY, filePath, readFile = readFileSync } = {}) {
  if (typeof envValue === 'string' && envValue.trim()) {
    const clean = token(envValue);
    if (clean.startsWith('{') || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(clean)) fail();
    return clean;
  }
  if (typeof filePath !== 'string' || !filePath) fail();
  let text;
  try { text = readFile(filePath, 'utf8'); } catch { fail(); }
  return parseApiKeyDocument(text);
}

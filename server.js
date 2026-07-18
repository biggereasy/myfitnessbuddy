import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createStore } from './storage.js';

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').replace(/\/$/, '');
const CLIENT_ID = process.env.WHOOP_CLIENT_ID || '';
const CLIENT_SECRET = process.env.WHOOP_CLIENT_SECRET || '';
const TOKEN_FILE = process.env.TOKEN_FILE || '/data/whoop-tokens.json';
const MCP_API_KEY = process.env.MCP_API_KEY || '';
const SCOPES = [
  'offline',
  'read:profile',
  'read:body_measurement',
  'read:recovery',
  'read:cycles',
  'read:sleep',
  'read:workout'
];

const WHOOP_AUTH_URL = 'https://api.prod.whoop.com/oauth/oauth2/auth';
const WHOOP_TOKEN_URL = 'https://api.prod.whoop.com/oauth/oauth2/token';
const WHOOP_API = 'https://api.prod.whoop.com/developer/v2';
let pendingState = null;

function json(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'access-control-allow-origin': '*',
    ...headers
  });
  res.end(data);
}

function text(res, status, body, headers = {}) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'access-control-allow-origin': '*',
    ...headers
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 2_000_000) reject(new Error('Request too large'));
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

function ensureDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function loadTokens() {
  try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); }
  catch { return null; }
}

function saveTokens(tokens) {
  ensureDir(TOKEN_FILE);
  const enriched = {
    ...tokens,
    obtained_at: Date.now(),
    expires_at: Date.now() + Number(tokens.expires_in || 3600) * 1000
  };
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(enriched, null, 2), { mode: 0o600 });
  return enriched;
}

async function exchangeToken(params) {
  const body = new URLSearchParams(params);
  const response = await fetch(WHOOP_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`WHOOP token error ${response.status}: ${JSON.stringify(payload)}`);
  return saveTokens(payload);
}

async function getAccessToken() {
  let tokens = loadTokens();
  if (!tokens) throw new Error('WHOOP is not authorized. Open /auth/start first.');
  if (tokens.expires_at && Date.now() < tokens.expires_at - 60_000) return tokens.access_token;
  if (!tokens.refresh_token) throw new Error('WHOOP token expired and no refresh token is available. Reauthorize at /auth/start.');
  tokens = await exchangeToken({
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token,
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    scope: SCOPES.join(' ')
  });
  return tokens.access_token;
}

async function whoopGet(endpoint, query = {}) {
  const token = await getAccessToken();
  const url = new URL(`${WHOOP_API}${endpoint}`);
  Object.entries(query).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  });
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`WHOOP API error ${response.status}: ${JSON.stringify(payload)}`);
  return payload;
}

const store = createStore({ whoopGet });

function limitArg(args, fallback = 7) {
  const n = Number(args?.limit ?? fallback);
  return Math.min(25, Math.max(1, Number.isFinite(n) ? Math.floor(n) : fallback));
}

function daysArg(args, fallback = 30, max = 365) {
  const n = Number(args?.days ?? fallback);
  return Math.min(max, Math.max(1, Number.isFinite(n) ? Math.floor(n) : fallback));
}

const tools = [
  {
    name: 'whoop_get_overview',
    description: 'Get the latest WHOOP recovery, cycle strain, sleep, and recent workouts in one response. Use this for a daily readiness overview.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
  },
  {
    name: 'whoop_get_recovery',
    description: 'Get recent WHOOP recovery scores, HRV, resting heart rate, SpO2, and skin temperature.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 25, default: 7 } } },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
  },
  {
    name: 'whoop_get_sleep',
    description: 'Get recent WHOOP sleep records including sleep performance, efficiency, consistency, stages, and sleep need.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 25, default: 7 } } },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
  },
  {
    name: 'whoop_get_cycles',
    description: 'Get recent WHOOP physiological cycles including day strain, kilojoules, and heart-rate metrics.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 25, default: 7 } } },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
  },
  {
    name: 'whoop_get_workouts',
    description: 'Get recent WHOOP workouts including sport, strain, duration, heart rate, calories/kilojoules, distance, and HR zones.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 } } },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
  },
  {
    name: 'whoop_get_profile',
    description: 'Get WHOOP basic profile and body measurements for the authenticated user.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
  },
  // ------------------------------------------------------------------
  // store-backed tools (local SQLite history — the memory layer)
  {
    name: 'whoop_sync',
    description: 'Sync WHOOP data into local storage. Run with days=90 (or more) once to backfill history; afterwards syncs are automatic and incremental. Returns record counts.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 365, description: 'How many days back to fetch. Omit for incremental sync since last run.' } } },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  },
  {
    name: 'whoop_get_daily_summaries',
    description: 'Get one row per day from local storage: recovery score, HRV, resting HR, day strain, calories, sleep hours/performance/efficiency, respiratory rate, and workouts. Use this for any question about history, patterns, or "how have I been doing" — it is far more efficient than the raw record tools.',
    inputSchema: {
      type: 'object',
      properties: {
        start_date: { type: 'string', description: 'YYYY-MM-DD (default: 30 days ago)' },
        end_date: { type: 'string', description: 'YYYY-MM-DD (default: today)' }
      }
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'whoop_get_trends',
    description: 'Get a time series plus summary statistics (latest, average, min, max, direction) for one metric over N days, from local storage. Metrics: recovery_score, hrv_ms, rhr, strain, sleep_hours, sleep_performance, sleep_efficiency, calories.',
    inputSchema: {
      type: 'object',
      properties: {
        metric: { type: 'string', enum: ['recovery_score', 'hrv_ms', 'rhr', 'strain', 'sleep_hours', 'sleep_performance', 'sleep_efficiency', 'calories'] },
        days: { type: 'integer', minimum: 7, maximum: 365, default: 30 }
      },
      required: ['metric']
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'whoop_export_markdown',
    description: 'Export the last N days of daily summaries and trends as a markdown document, suitable for saving or pasting into another tool.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 7, maximum: 365, default: 30 } } },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'whoop_storage_status',
    description: 'Report local storage state: record counts per kind, earliest/latest day stored, and last sync time.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  // ------------------------------------------------------------------
  // nutrition tools (user-logged meals + recipes, same local store)
  {
    name: 'log_meal',
    description: 'Log a meal the user ate. If the user describes food without exact macros, ESTIMATE calories/protein/carbs/fat yourself and pass estimated: true, telling the user your estimate. Or pass recipe_name (with optional servings) to log a saved recipe. Returns running totals for the day.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'What was eaten, e.g. "chicken burrito bowl, double rice"' },
        recipe_name: { type: 'string', description: 'Name of a saved recipe to log instead of explicit macros' },
        servings: { type: 'number', default: 1, description: 'Servings of the recipe (recipe macros are per serving)' },
        meal_type: { type: 'string', enum: ['breakfast', 'lunch', 'dinner', 'snack'] },
        calories: { type: 'number' },
        protein_g: { type: 'number' },
        carbs_g: { type: 'number' },
        fat_g: { type: 'number' },
        notes: { type: 'string' },
        day: { type: 'string', description: 'YYYY-MM-DD; defaults to today in the user\'s timezone. Use for backfilling ("yesterday I had...")' },
        estimated: { type: 'boolean', description: 'true if the macros are AI-estimated rather than user-provided' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'delete_meal',
    description: 'Delete a logged meal by its id (ids are returned by log_meal and get_meals). Use when the user corrects a mistaken log.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  },
  {
    name: 'get_meals',
    description: 'List logged meals with their macros and ids. Defaults to today; pass start_date/end_date for a range.',
    inputSchema: {
      type: 'object',
      properties: {
        start_date: { type: 'string', description: 'YYYY-MM-DD' },
        end_date: { type: 'string', description: 'YYYY-MM-DD' }
      }
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'save_recipe',
    description: 'Save or update a reusable recipe with per-serving macros, so the user can later say "log the usual breakfast". Saving again under the same name overwrites.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        calories: { type: 'number', description: 'kcal per serving' },
        protein_g: { type: 'number' },
        carbs_g: { type: 'number' },
        fat_g: { type: 'number' },
        notes: { type: 'string', description: 'Ingredients or preparation notes' }
      },
      required: ['name']
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'list_recipes',
    description: 'List all saved recipes with their per-serving macros.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  }
];

async function callTool(name, args = {}) {
  if (name === 'whoop_get_overview') {
    const [recovery, cycles, sleep, workouts] = await Promise.all([
      whoopGet('/recovery', { limit: 1 }),
      whoopGet('/cycle', { limit: 1 }),
      whoopGet('/activity/sleep', { limit: 1 }),
      whoopGet('/activity/workout', { limit: 5 })
    ]);
    return { recovery: recovery.records?.[0] ?? null, cycle: cycles.records?.[0] ?? null, sleep: sleep.records?.[0] ?? null, workouts: workouts.records ?? [] };
  }
  if (name === 'whoop_get_recovery') return whoopGet('/recovery', { limit: limitArg(args) });
  if (name === 'whoop_get_sleep') return whoopGet('/activity/sleep', { limit: limitArg(args) });
  if (name === 'whoop_get_cycles') return whoopGet('/cycle', { limit: limitArg(args) });
  if (name === 'whoop_get_workouts') return whoopGet('/activity/workout', { limit: limitArg(args, 10) });
  if (name === 'whoop_get_profile') {
    const [profile, body] = await Promise.all([
      whoopGet('/user/profile/basic'),
      whoopGet('/user/measurement/body')
    ]);
    return { profile, body_measurements: body };
  }

  // store-backed tools
  if (name === 'whoop_sync') {
    return store.sync({ days: args?.days ? daysArg(args, 90, 365) : undefined });
  }
  if (name === 'whoop_get_daily_summaries') {
    const freshness = await store.ensureFresh();
    return { freshness, days: store.getDailySummaries({ startDate: args?.start_date, endDate: args?.end_date }) };
  }
  if (name === 'whoop_get_trends') {
    const freshness = await store.ensureFresh();
    return { freshness, ...store.getTrends({ metric: args?.metric, days: daysArg(args) }) };
  }
  if (name === 'whoop_export_markdown') {
    await store.ensureFresh();
    return { markdown: store.exportMarkdown({ days: daysArg(args) }) };
  }
  if (name === 'whoop_storage_status') {
    return store.status();
  }

  // nutrition tools
  if (name === 'log_meal') return store.logMeal(args);
  if (name === 'delete_meal') return store.deleteMeal(args);
  if (name === 'get_meals') return store.getMeals({ startDate: args?.start_date, endDate: args?.end_date });
  if (name === 'save_recipe') return store.saveRecipe(args);
  if (name === 'list_recipes') return store.listRecipes();

  throw new Error(`Unknown tool: ${name}`);
}

function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message, data) { return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } }; }

async function handleMcp(req, res, url) {
  if (MCP_API_KEY && url.searchParams.get('key') !== MCP_API_KEY) {
    return json(res, 401, { error: 'Invalid or missing MCP key' });
  }
  if (req.method === 'GET') {
    res.writeHead(405, { allow: 'POST, OPTIONS', 'access-control-allow-origin': '*' });
    return res.end();
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type, accept, mcp-protocol-version, mcp-session-id, authorization'
    });
    return res.end();
  }
  if (req.method !== 'POST') return text(res, 405, 'Method Not Allowed');

  let message;
  try { message = JSON.parse(await readBody(req)); }
  catch (error) { return json(res, 400, rpcError(null, -32700, 'Parse error', error.message)); }

  if (!message?.method) return json(res, 400, rpcError(message?.id, -32600, 'Invalid Request'));
  if (message.id === undefined || message.id === null) {
    res.writeHead(202, { 'access-control-allow-origin': '*' });
    return res.end();
  }

  try {
    if (message.method === 'initialize') {
      return json(res, 200, rpcResult(message.id, {
        protocolVersion: message.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'reiggums-whoop-mcp', version: '2.2.0' },
        instructions: 'Read-only WHOOP connector with local history. Use whoop_get_overview for today, whoop_get_daily_summaries and whoop_get_trends for anything historical, and whoop_sync once with days=90 to backfill.'
      }), { 'MCP-Protocol-Version': message.params?.protocolVersion || '2025-03-26' });
    }
    if (message.method === 'ping') return json(res, 200, rpcResult(message.id, {}));
    if (message.method === 'tools/list') return json(res, 200, rpcResult(message.id, { tools }));
    if (message.method === 'tools/call') {
      const output = await callTool(message.params?.name, message.params?.arguments || {});
      return json(res, 200, rpcResult(message.id, {
        content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
        structuredContent: output,
        isError: false
      }));
    }
    return json(res, 200, rpcError(message.id, -32601, `Method not found: ${message.method}`));
  } catch (error) {
    return json(res, 200, rpcResult(message.id, {
      content: [{ type: 'text', text: `Error: ${error.message}` }],
      isError: true
    }));
  }
}

const server = http.createServer(async (req, res) => {
  const base = PUBLIC_URL || `http://${req.headers.host}`;
  const url = new URL(req.url, base);

  try {
    if (url.pathname === '/health') {
      return json(res, 200, { ok: true, service: 'reiggums-whoop-mcp', version: '2.2.0', authorized: Boolean(loadTokens()) });
    }
    if (url.pathname === '/auth/status') {
      const tokens = loadTokens();
      return json(res, 200, { configured: Boolean(CLIENT_ID && CLIENT_SECRET && PUBLIC_URL), authorized: Boolean(tokens), expires_at: tokens?.expires_at ?? null });
    }
    if (url.pathname === '/auth/start') {
      if (!CLIENT_ID || !CLIENT_SECRET || !PUBLIC_URL) return text(res, 500, 'Missing WHOOP_CLIENT_ID, WHOOP_CLIENT_SECRET, or PUBLIC_URL.');
      pendingState = crypto.randomBytes(4).toString('hex');
      const auth = new URL(WHOOP_AUTH_URL);
      auth.searchParams.set('response_type', 'code');
      auth.searchParams.set('client_id', CLIENT_ID);
      auth.searchParams.set('redirect_uri', `${PUBLIC_URL}/auth/callback`);
      auth.searchParams.set('scope', SCOPES.join(' '));
      auth.searchParams.set('state', pendingState);
      res.writeHead(302, { location: auth.toString() });
      return res.end();
    }
    if (url.pathname === '/auth/callback') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const oauthError = url.searchParams.get('error');
      if (oauthError) return text(res, 400, `WHOOP authorization failed: ${oauthError}`);
      if (!code || !state || !pendingState || state !== pendingState) return text(res, 400, 'Invalid OAuth callback or state. Start again at /auth/start.');
      pendingState = null;
      await exchangeToken({
        grant_type: 'authorization_code',
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: `${PUBLIC_URL}/auth/callback`
      });
      return text(res, 200, 'WHOOP authorization complete. You can close this tab and connect the /mcp endpoint in ChatGPT.');
    }
    if (url.pathname === '/mcp') return handleMcp(req, res, url);
    if (url.pathname === '/export.md') {
      if (MCP_API_KEY && url.searchParams.get('key') !== MCP_API_KEY) {
        return json(res, 401, { error: 'Invalid or missing key' });
      }
      const days = Math.min(365, Math.max(7, Number(url.searchParams.get('days')) || 30));
      await store.ensureFresh();
      return text(res, 200, store.exportMarkdown({ days }), { 'content-type': 'text/markdown; charset=utf-8' });
    }
    if (url.pathname === '/') {
      return json(res, 200, {
        service: 'Reiggums WHOOP MCP',
        version: '2.2.0',
        health: `${base}/health`,
        authorize: `${base}/auth/start`,
        status: `${base}/auth/status`,
        mcp: `${base}/mcp${MCP_API_KEY ? '?key=YOUR_MCP_API_KEY' : ''}`,
        export: `${base}/export.md${MCP_API_KEY ? '?key=YOUR_MCP_API_KEY' : ''}`
      });
    }
    return text(res, 404, 'Not Found');
  } catch (error) {
    console.error(error);
    return json(res, 500, { error: error.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Reiggums WHOOP MCP v2.2 listening on port ${PORT}`);
  console.log(`MCP endpoint: ${PUBLIC_URL || `http://localhost:${PORT}`}/mcp`);
});

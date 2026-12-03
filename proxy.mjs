#!/usr/bin/env node
// Transparent local proxy for the Figma remote MCP server.
// Claude Code -> http://127.0.0.1:3846/mcp -> https://mcp.figma.com/mcp
// Zero dependencies. Streams SSE responses through untouched.

import http from 'node:http';
import https from 'node:https';
import { timingSafeEqual } from 'node:crypto';

// ---------- config ----------
const PORT = Number(process.env.PORT) || 3846;
const HOST = '127.0.0.1';
const UPSTREAM = new URL(process.env.UPSTREAM_URL || 'https://mcp.figma.com/mcp');
const FIGMA_TOKEN = process.env.FIGMA_TOKEN || '';
// legacy : hide protected-resource metadata so the client does OAuth without a `resource`
//          param (token is issued for Figma's own resource). Default.
// rewrite: serve protected-resource metadata with resource = this proxy's URL.
// token  : proxy injects FIGMA_TOKEN (personal access token); no OAuth in the client.
const AUTH_MODE = FIGMA_TOKEN ? 'token' : (process.env.AUTH_MODE || 'legacy');
const PROXY_KEY = process.env.PROXY_KEY || '';
const QUIET = process.env.QUIET === '1';
const SELF = `http://${HOST}:${PORT}`;
const MCP_PATH = '/mcp';

if (AUTH_MODE === 'token' && !PROXY_KEY) {
  console.error('FIGMA_TOKEN is set: also set PROXY_KEY, so other local programs cannot use your token.');
  process.exit(1);
}
if (!['legacy', 'rewrite', 'token'].includes(AUTH_MODE)) {
  console.error(`Unknown AUTH_MODE "${AUTH_MODE}" (use legacy, rewrite, or set FIGMA_TOKEN).`);
  process.exit(1);
}

// Request headers passed to Figma; everything else (host, connection, our key, ...) is dropped.
const REQ_HEADERS = new Set([
  'content-type', 'accept', 'authorization', 'user-agent',
  'mcp-session-id', 'mcp-protocol-version', 'last-event-id',
]);
// Response headers passed back to the client.
const RES_HEADERS = new Set([
  'content-type', 'content-length', 'cache-control', 'mcp-session-id', 'retry-after',
  'www-authenticate', 'x-figma-plan-tier', 'x-figma-rate-limit-type', 'x-figma-upgrade-link',
]);

const client = UPSTREAM.protocol === 'http:' ? http : https; // http only for local testing
const agent = new client.Agent({ keepAlive: true });

// ---------- OAuth discovery (cached upstream metadata) ----------
let prmCache, asCache;
async function getJson(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}
async function upstreamPRM() {
  return (prmCache ??= getJson(new URL('/.well-known/oauth-protected-resource', UPSTREAM.origin))
    .catch((e) => { prmCache = undefined; throw e; }));
}
async function upstreamAS() {
  return (asCache ??= upstreamPRM()
    .then((prm) => getJson(new URL('/.well-known/oauth-authorization-server', prm.authorization_servers[0])))
    .catch((e) => { asCache = undefined; throw e; }));
}

function rewriteWwwAuthenticate(value) {
  if (AUTH_MODE === 'token') return undefined; // the proxy handles auth itself
  if (AUTH_MODE === 'rewrite') {
    return value.replace(/resource_metadata="[^"]*"/, `resource_metadata="${SELF}/.well-known/oauth-protected-resource"`);
  }
  // legacy: drop resource_metadata so the client falls back to AS metadata on our origin
  return value.replace(/\s*resource_metadata="[^"]*",?/, ' ').replace(/,\s*$/, '').trim();
}

async function handleWellKnown(req, res, path) {
  try {
    if (path.startsWith('/.well-known/oauth-protected-resource')) {
      if (AUTH_MODE !== 'rewrite') return send(res, 404, { error: 'not_found' });
      const prm = await upstreamPRM();
      return send(res, 200, { ...prm, resource: `${SELF}${MCP_PATH}` });
    }
    if (path.startsWith('/.well-known/oauth-authorization-server') || path.startsWith('/.well-known/openid-configuration')) {
      if (AUTH_MODE === 'token') return send(res, 404, { error: 'not_found' });
      return send(res, 200, await upstreamAS());
    }
    return send(res, 404, { error: 'not_found' });
  } catch (e) {
    return send(res, 502, { error: 'upstream_metadata_failed', detail: String(e.message || e) });
  }
}

// ---------- MCP forwarding ----------
function forward(req, res, body, started) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (REQ_HEADERS.has(k)) headers[k] = v;
  headers['accept-encoding'] = 'identity';
  if (AUTH_MODE === 'token') {
    delete headers.authorization;
    headers['x-figma-token'] = FIGMA_TOKEN;
  }
  if (body.length) headers['content-length'] = body.length;

  const target = new URL(UPSTREAM);
  target.search = new URL(req.url, SELF).search;

  const up = client.request(target, { method: req.method, headers, agent }, (upRes) => {
    const out = {};
    for (const [k, v] of Object.entries(upRes.headers)) {
      if (!RES_HEADERS.has(k)) continue;
      if (k === 'www-authenticate') {
        const w = rewriteWwwAuthenticate(String(v));
        if (w) out[k] = w;
      } else out[k] = v;
    }
    res.writeHead(upRes.statusCode, out);
    res.flushHeaders();
    upRes.pipe(res); // streams SSE chunk-by-chunk with backpressure
    upRes.on('end', () => logLine(req, body, upRes.statusCode, started, upRes.headers['content-type']));
    upRes.on('error', () => res.destroy());
  });

  up.on('error', (e) => {
    if (!res.headersSent) send(res, 502, { error: 'upstream_error', detail: e.message });
    else res.destroy();
    logLine(req, body, 502, started, e.code);
  });

  // Client went away before we finished: cancel the upstream call too.
  res.on('close', () => { if (!res.writableFinished) up.destroy(); });

  up.end(body);
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const started = Date.now();
  req.socket.setNoDelay(true);
  const path = new URL(req.url, SELF).pathname;

  if (path === '/healthz') return send(res, 200, { ok: true, upstream: UPSTREAM.href, authMode: AUTH_MODE });
  if (path.startsWith('/.well-known/')) return handleWellKnown(req, res, path);
  if (path !== MCP_PATH) return send(res, 404, { error: 'not_found' });
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) return send(res, 405, { error: 'method_not_allowed' });
  if (PROXY_KEY && !keyOk(req.headers['x-proxy-key'])) return send(res, 403, { error: 'bad_proxy_key' });

  const chunks = [];
  for await (const c of req) chunks.push(c);
  forward(req, res, Buffer.concat(chunks), started);
});

server.requestTimeout = 0;     // long tool calls / SSE streams must not be cut off
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;

server.listen(PORT, HOST, () => {
  console.log(`figma-mcp-proxy listening on ${SELF}${MCP_PATH}`);
  console.log(`  upstream : ${UPSTREAM.href}`);
  console.log(`  auth mode: ${AUTH_MODE}${PROXY_KEY ? ' (X-Proxy-Key required)' : ''}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); process.exit(0); });

// ---------- helpers ----------
function send(res, status, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
  res.end(b);
}

function keyOk(given) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given), b = Buffer.from(PROXY_KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}

function logLine(req, body, status, started, extra) {
  if (QUIET) return;
  let rpc = '';
  try {
    const msg = JSON.parse(body.toString() || 'null');
    const one = (m) => (m?.method ? m.method + (m.params?.name ? `:${m.params.name}` : '') : m?.id !== undefined ? 'response' : '');
    rpc = Array.isArray(msg) ? msg.map(one).join(',') : one(msg);
  } catch {}
  const ms = Date.now() - started;
  console.log(`${new Date().toISOString()} ${req.method} ${status} ${ms}ms ${rpc}${extra ? ` [${extra}]` : ''}`);
}

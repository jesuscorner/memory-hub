// src/server.mjs — Memory Hub Admin BFF
// Pure Node.js, no external dependencies

import http from 'node:http';
import crypto from 'node:crypto';
import { URL, URLSearchParams } from 'node:url';
import { readFileSync, existsSync, statSync, createReadStream } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const PORT = parseInt(process.env.PORT || '3000', 10);
const NODE_ENV = process.env.NODE_ENV || 'development';
const APP_NAME = process.env.APP_NAME || 'Memory Hub Admin';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${PORT}`).replace(/\/$/, '');
const OIDC_ISSUER = (process.env.OIDC_ISSUER || 'https://keycloak.example.com/realms/master').replace(/\/$/, '');
const OIDC_CLIENT_ID = process.env.OIDC_CLIENT_ID || 'memory-hub-admin';
const OIDC_CLIENT_SECRET = process.env.OIDC_CLIENT_SECRET || '';
const OIDC_REDIRECT_URI = process.env.OIDC_REDIRECT_URI || `${PUBLIC_BASE_URL}/api/auth/oidc/callback`;
const OIDC_SCOPES = process.env.OIDC_SCOPES || 'openid email profile';
const OIDC_ADMIN_ROLE = process.env.OIDC_ADMIN_ROLE || 'admin';
const MEMORY_HUB_URL = (process.env.MEMORY_HUB_URL || 'http://plugin-host:7780').replace(/\/$/, '');
const MEMORY_HUB_TOKEN = process.env.MEMORY_HUB_TOKEN || '';
const MEMORY_HUB_WORKSPACE = process.env.MEMORY_HUB_WORKSPACE || 'default-ws';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_MAX_AGE_MS = parseInt(process.env.SESSION_MAX_AGE_MS || String(8 * 3600 * 1000), 10);
const STATIC_DIR = join(__dirname, '..', 'public');
const STARTED_AT = new Date().toISOString();
const IS_SECURE = PUBLIC_BASE_URL.startsWith('https://');

if (!OIDC_CLIENT_SECRET) console.warn('[warn] OIDC_CLIENT_SECRET is not set');
if (!MEMORY_HUB_TOKEN) console.warn('[warn] MEMORY_HUB_TOKEN is not set');

// ---------------------------------------------------------------------------
// OIDC Discovery
// ---------------------------------------------------------------------------
let oidcConfig = null;

async function loadOidcConfig() {
  const resp = await fetch(`${OIDC_ISSUER}/.well-known/openid-configuration`);
  if (!resp.ok) throw new Error(`OIDC discovery failed: ${resp.status}`);
  oidcConfig = await resp.json();
  console.log(`[oidc] discovered: ${oidcConfig.issuer}`);
}

// ---------------------------------------------------------------------------
// Session store
// ---------------------------------------------------------------------------
const sessions = new Map(); // sessionId → SessionData
const pendingAuths = new Map(); // state → { nonce, expiresAt }

function cleanupExpired() {
  const now = Date.now();
  for (const [id, s] of sessions) { if (s.expiresAt < now) sessions.delete(id); }
  for (const [state, p] of pendingAuths) { if (p.expiresAt < now) pendingAuths.delete(state); }
}

// ---------------------------------------------------------------------------
// HMAC helpers
// ---------------------------------------------------------------------------
function hmacSign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');
}

function signSessionId(sessionId) {
  return `${sessionId}.${hmacSign(sessionId)}`;
}

function verifySessionCookie(cookieValue) {
  if (!cookieValue) return null;
  const dot = cookieValue.lastIndexOf('.');
  if (dot < 0) return null;
  const sessionId = cookieValue.slice(0, dot);
  const sig = cookieValue.slice(dot + 1);
  const expected = hmacSign(sessionId);
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig, 'base64url'), Buffer.from(expected, 'base64url'))) return null;
  } catch { return null; }
  return sessionId;
}

function createSession(user) {
  const sessionId = crypto.randomUUID();
  sessions.set(sessionId, { ...user, createdAt: Date.now(), expiresAt: Date.now() + SESSION_MAX_AGE_MS });
  return { sessionId, cookieValue: signSessionId(sessionId) };
}

function getSession(cookieValue) {
  const sessionId = verifySessionCookie(cookieValue);
  if (!sessionId) return null;
  const session = sessions.get(sessionId);
  if (!session) return null;
  if (session.expiresAt < Date.now()) { sessions.delete(sessionId); return null; }
  return session;
}

function deleteSession(cookieValue) {
  const sessionId = verifySessionCookie(cookieValue);
  if (sessionId) sessions.delete(sessionId);
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------
function parseCookies(req) {
  const cookies = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    cookies[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return cookies;
}

function setSessionCookie(res, cookieValue) {
  const attrs = [`mha_sid=${encodeURIComponent(cookieValue)}`, 'Path=/', `Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}`, 'HttpOnly', 'SameSite=Lax'];
  if (IS_SECURE) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(res) {
  const attrs = ['mha_sid=', 'Path=/', 'Max-Age=0', 'HttpOnly', 'SameSite=Lax'];
  if (IS_SECURE) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------
function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(payload);
}

function sendRedirect(res, url) {
  res.writeHead(302, { Location: url, 'cache-control': 'no-store' });
  res.end();
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' });
  res.end(html);
}

// ---------------------------------------------------------------------------
// Body parser
// ---------------------------------------------------------------------------
async function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : null);
      } catch { reject(Object.assign(new Error('invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// JWT / role helpers
// ---------------------------------------------------------------------------
function parseJwtClaims(jwt) {
  try {
    const parts = String(jwt).split('.');
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch { return null; }
}

function getUserRoles(claims) {
  const roles = [...(claims?.realm_access?.roles ?? [])];
  const clientRoles = claims?.resource_access?.[OIDC_CLIENT_ID]?.roles ?? [];
  roles.push(...clientRoles);
  return roles;
}

function isAdminUser(claims) {
  if (!OIDC_ADMIN_ROLE) return true;
  return getUserRoles(claims).includes(OIDC_ADMIN_ROLE);
}

// ---------------------------------------------------------------------------
// OIDC helpers
// ---------------------------------------------------------------------------
function buildAuthUrl() {
  const state = crypto.randomBytes(16).toString('base64url');
  const nonce = crypto.randomBytes(16).toString('base64url');
  pendingAuths.set(state, { nonce, expiresAt: Date.now() + 10 * 60 * 1000 });
  const url = new URL(oidcConfig.authorization_endpoint);
  url.searchParams.set('client_id', OIDC_CLIENT_ID);
  url.searchParams.set('redirect_uri', OIDC_REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', OIDC_SCOPES);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  return url.toString();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

async function exchangeCode(code) {
  const resp = await fetch(oidcConfig.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: OIDC_REDIRECT_URI, client_id: OIDC_CLIENT_ID, client_secret: OIDC_CLIENT_SECRET }).toString(),
  });
  if (!resp.ok) throw new Error(`token exchange failed: ${resp.status} ${await resp.text()}`);
  return resp.json();
}

function buildLogoutUrl(idToken) {
  const url = new URL(oidcConfig.end_session_endpoint);
  if (idToken) url.searchParams.set('id_token_hint', idToken);
  url.searchParams.set('post_logout_redirect_uri', `${PUBLIC_BASE_URL}/login`);
  return url.toString();
}

// ---------------------------------------------------------------------------
// Memory-Hub proxy client
// ---------------------------------------------------------------------------
async function hubRequest(method, path, body) {
  const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${MEMORY_HUB_TOKEN}` };
  if (MEMORY_HUB_WORKSPACE) headers['X-Workspace-Id'] = MEMORY_HUB_WORKSPACE;
  const opts = { method, headers };
  if (body != null) opts.body = JSON.stringify(body);
  const resp = await fetch(`${MEMORY_HUB_URL}${path}`, opts);
  let data;
  try { data = await resp.json(); } catch { data = { error: 'invalid response from hub' }; }
  return { status: resp.status, data };
}

// ---------------------------------------------------------------------------
// Static file server
// ---------------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };

function serveStatic(res, filePath) {
  try {
    const stat = statSync(filePath);
    const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    const isHtml = ext === '.html';
    res.writeHead(200, { 'content-type': mime, 'content-length': stat.size, 'cache-control': isHtml ? 'no-store' : 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' });
    createReadStream(filePath).pipe(res);
  } catch { serveIndex(res); }
}

function serveIndex(res) {
  const indexPath = join(STATIC_DIR, 'index.html');
  if (existsSync(indexPath)) {
    const content = readFileSync(indexPath);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': content.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' });
    res.end(content);
  } else {
    sendJson(res, 503, { error: 'frontend not built yet — run docker compose build' });
  }
}

// ---------------------------------------------------------------------------
// Request dispatcher
// ---------------------------------------------------------------------------
async function handleRequest(req, res) {
  res.setHeader('x-content-type-options', 'nosniff');

  let url;
  try { url = new URL(req.url, `http://localhost:${PORT}`); }
  catch { return sendJson(res, 400, { error: 'invalid URL' }); }

  const { pathname, searchParams } = url;
  const method = req.method;

  try {
    // Health (no auth)
    if (method === 'GET' && pathname === '/health') {
      cleanupExpired();
      return sendJson(res, 200, { status: 'ok', app: APP_NAME, uptime: process.uptime(), started_at: STARTED_AT, sessions: sessions.size });
    }

    // Login
    if (method === 'GET' && pathname === '/login') {
      if (!oidcConfig) return sendHtml(res, 503, '<h1>OIDC not ready. Please try again in a moment.</h1>');
      return sendRedirect(res, buildAuthUrl());
    }

    // OIDC callback
    if (method === 'GET' && pathname === '/api/auth/oidc/callback') {
      const code = searchParams.get('code');
      const state = searchParams.get('state');
      const error = searchParams.get('error');
      if (error) return sendHtml(res, 400, `<h1>Login error: ${escapeHtml(error)}</h1><p>${escapeHtml(searchParams.get('error_description') || '')}</p><a href="/login">Try again</a>`);
      if (!code || !state) return sendHtml(res, 400, '<h1>Invalid callback</h1>');
      const pending = pendingAuths.get(state);
      if (!pending || pending.expiresAt < Date.now()) {
        pendingAuths.delete(state);
        return sendHtml(res, 400, '<h1>Invalid or expired state. Please <a href="/login">sign in again</a>.</h1>');
      }
      pendingAuths.delete(state);
      const tokens = await exchangeCode(code);
      // The tokens come from a direct back-channel exchange authenticated with the
      // client secret; still bind the login to this browser via the nonce.
      const idClaims = tokens.id_token ? parseJwtClaims(tokens.id_token) : null;
      if (!idClaims || idClaims.nonce !== pending.nonce) return sendHtml(res, 400, '<h1>Invalid login response (nonce mismatch). Please <a href="/login">sign in again</a>.</h1>');
      const claims = parseJwtClaims(tokens.access_token || tokens.id_token);
      if (!claims) return sendHtml(res, 400, '<h1>Could not read the identity token</h1>');
      if (!isAdminUser(claims)) return sendHtml(res, 403, `<h1>Access denied</h1><p>The <code>${OIDC_ADMIN_ROLE}</code> role is required in your OIDC provider.</p><a href="/login">Back</a>`);
      const { cookieValue } = createSession({ sub: claims.sub, email: claims.email, name: claims.name || claims.preferred_username, preferred_username: claims.preferred_username, roles: getUserRoles(claims), idToken: tokens.id_token });
      setSessionCookie(res, cookieValue);
      return sendRedirect(res, '/');
    }

    // Logout
    if (method === 'GET' && pathname === '/logout') {
      const cookies = parseCookies(req);
      const session = getSession(cookies.mha_sid);
      const idToken = session?.idToken;
      deleteSession(cookies.mha_sid);
      clearSessionCookie(res);
      if (oidcConfig?.end_session_endpoint) return sendRedirect(res, buildLogoutUrl(idToken));
      return sendRedirect(res, '/login');
    }

    // API routes — require session
    if (pathname.startsWith('/api/')) {
      const cookies = parseCookies(req);
      const session = getSession(cookies.mha_sid);
      if (!session) {
        return sendJson(res, 401, { error: 'not authenticated' });
      }

      // GET /api/me
      if (method === 'GET' && pathname === '/api/me') {
        return sendJson(res, 200, { sub: session.sub, email: session.email, name: session.name, preferred_username: session.preferred_username, roles: session.roles });
      }

      // GET /api/stats
      if (method === 'GET' && pathname === '/api/stats') {
        const { status, data } = await hubRequest('GET', '/admin/stats');
        return sendJson(res, status, data);
      }

      // GET /api/memories
      if (method === 'GET' && pathname === '/api/memories') {
        const fwd = new URLSearchParams();
        for (const k of ['limit', 'offset', 'status', 'truth_status', 'type', 'origin', 'scope', 'project_id', 'agent_id', 'source_type', 'since', 'min_importance', 'pinned']) {
          if (searchParams.has(k)) fwd.set(k, searchParams.get(k));
        }
        const q = fwd.toString() ? `?${fwd}` : '';
        const { status, data } = await hubRequest('GET', `/memories${q}`);
        return sendJson(res, status, data);
      }

      // POST /api/memories/search
      if (method === 'POST' && pathname === '/api/memories/search') {
        const body = await readBody(req);
        const { status, data } = await hubRequest('POST', '/memories/search', body);
        return sendJson(res, status, data);
      }

      // Memory detail routes  /api/memories/:id[/:action]
      const memMatch = pathname.match(/^\/api\/memories\/([^/]+)(?:\/([^/]+))?$/);
      if (memMatch) {
        const [, memId, action] = memMatch;
        if (method === 'GET' && !action) {
          const { status, data } = await hubRequest('GET', `/memories/${memId}`);
          return sendJson(res, status, data);
        }
        if (method === 'PATCH' && !action) {
          const body = await readBody(req);
          const { status, data } = await hubRequest('PATCH', `/memories/${memId}`, body);
          return sendJson(res, status, data);
        }
        if (method === 'DELETE' && !action) {
          const qp = new URLSearchParams();
          if (searchParams.get('hard') === 'true') qp.set('hard', 'true');
          if (searchParams.get('reason')) qp.set('reason', searchParams.get('reason'));
          const { status, data } = await hubRequest('DELETE', `/memories/${memId}${qp.toString() ? `?${qp}` : ''}`);
          return sendJson(res, status, data);
        }
        if (method === 'POST' && action === 'review') {
          const body = await readBody(req);
          const { status, data } = await hubRequest('POST', `/memories/${memId}/review`, body);
          return sendJson(res, status, data);
        }
        if (method === 'POST' && action === 'supersede') {
          const body = await readBody(req);
          const { status, data } = await hubRequest('POST', `/memories/${memId}/supersede`, body);
          return sendJson(res, status, data);
        }
        if (method === 'POST' && action === 'resolve') {
          const body = await readBody(req);
          const { status, data } = await hubRequest('POST', `/memories/${memId}/resolve`, body);
          return sendJson(res, status, data);
        }
      }

      // POST /api/conflicts/auto-resolve
      if (method === 'POST' && pathname === '/api/conflicts/auto-resolve') {
        const body = (await readBody(req)) ?? {};
        const { status, data } = await hubRequest('POST', '/memories/conflicts/auto-resolve', body);
        return sendJson(res, status, data);
      }

      // GET /api/documents
      if (method === 'GET' && pathname === '/api/documents') {
        const fwd = new URLSearchParams();
        if (searchParams.has('limit')) fwd.set('limit', searchParams.get('limit'));
        if (searchParams.has('offset')) fwd.set('offset', searchParams.get('offset'));
        const { status, data } = await hubRequest('GET', `/documents${fwd.toString() ? `?${fwd}` : ''}`);
        return sendJson(res, status, data);
      }

      // GET /api/audit
      if (method === 'GET' && pathname === '/api/audit') {
        const fwd = new URLSearchParams();
        for (const k of ['workspace', 'since', 'limit']) {
          if (searchParams.has(k)) fwd.set(k, searchParams.get(k));
        }
        const { status, data } = await hubRequest('GET', `/audit${fwd.toString() ? `?${fwd}` : ''}`);
        return sendJson(res, status, data);
      }

      return sendJson(res, 404, { error: 'not found' });
    }

    // Static files + SPA fallback
    if (method === 'GET') {
      // Require session for everything except /login
      if (pathname !== '/login') {
        const cookies = parseCookies(req);
        if (!getSession(cookies.mha_sid)) return sendRedirect(res, '/login');
      }
      const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
      const filePath = join(STATIC_DIR, relative);
      if (existsSync(filePath) && statSync(filePath).isFile()) return serveStatic(res, filePath);
      return serveIndex(res);
    }

    sendJson(res, 405, { error: 'method not allowed' });
  } catch (err) {
    const status = err?.status || 500;
    if (status < 500) return sendJson(res, status, { error: err.message });
    console.error(`[error] ${method} ${pathname}:`, err);
    sendJson(res, 500, { error: 'internal server error' });
  }
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
async function main() {
  let retries = 6;
  while (retries > 0) {
    try { await loadOidcConfig(); break; }
    catch (err) {
      retries--;
      console.warn(`[oidc] discovery failed (${err.message}), retries left: ${retries}`);
      if (retries === 0) console.error('[oidc] could not discover OIDC config; /login will fail until resolved');
      else await new Promise(r => setTimeout(r, 5000));
    }
  }

  setInterval(cleanupExpired, 5 * 60 * 1000);

  http.createServer(handleRequest).listen(PORT, '0.0.0.0', () => {
    console.log(`[memory-hub-admin] listening on http://0.0.0.0:${PORT}`);
    console.log(`[memory-hub-admin] public_url=${PUBLIC_BASE_URL}`);
    console.log(`[memory-hub-admin] hub=${MEMORY_HUB_URL}`);
    console.log(`[memory-hub-admin] oidc_issuer=${OIDC_ISSUER}`);
    console.log(`[memory-hub-admin] static_dir=${STATIC_DIR}`);
  });
}

main().catch(err => { console.error('[fatal]', err); process.exit(1); });

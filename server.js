const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const { WebSocketServer, WebSocket } = require('ws');
const auth = require('./auth');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = path.join(__dirname, 'data', 'notes.json');
const COOKIE_NAME = 'cn_session';
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const CORS_ORIGINS = new Set([
  'https://notebook.soep.org',
  'https://notes.soep.org',
]);
const MAX_NOTES = 500;
const MAX_TEXT = 100000;
const RATE_WINDOW_MS = 5000;
const RATE_MAX = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const MAX_BODY = 8 * 1024;
const UPLOAD_DIR = path.join(__dirname, 'data', 'uploads');
const MAX_FILE = 50 * 1024 * 1024;
const MAX_FILE_NAME = 200;
const UPLOAD_WINDOW_MS = 60 * 1000;
const UPLOAD_MAX = 10;
const PREVIEW_WINDOW_MS = 60 * 1000;
const PREVIEW_MAX = 60;
// Only these are served inline (for previews); everything else is a forced download.
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// ---------- Notes storage ----------

let notes = loadNotes();
let saveTimer = null;

function loadNotes() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed.slice(-MAX_NOTES) : [];
  } catch {
    return [];
  }
}

function saveNotesNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(notes));
  fs.renameSync(tmp, DATA_FILE);
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNotesNow, 250);
}

function addNote(note, canReceive) {
  notes.push(note);
  if (notes.length > MAX_NOTES) {
    const dropped = notes.slice(0, notes.length - MAX_NOTES);
    notes = notes.slice(-MAX_NOTES);
    for (const old of dropped) if (old.file) removeUpload(old.file.id);
  }
  scheduleSave();
  broadcast({ type: 'note', note }, undefined, canReceive);
}

// ---------- File uploads ----------

function uploadPath(id) {
  return path.join(UPLOAD_DIR, id);
}

function removeUpload(id) {
  fs.rm(uploadPath(id), { force: true }, () => {});
}

// Delete partial uploads and files whose notes were pruned while the server was down.
function pruneUploads() {
  let entries;
  try {
    entries = fs.readdirSync(UPLOAD_DIR);
  } catch {
    return;
  }
  const keep = new Set(notes.filter((n) => n.file).map((n) => n.file.id));
  for (const name of entries) {
    if (!keep.has(name)) fs.rmSync(path.join(UPLOAD_DIR, name), { force: true });
  }
}

function cleanFileName(raw) {
  const name = String(raw || '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069/\\]/g, '')
    .trim()
    .replace(/^\.+/, '');
  return [...name].slice(0, MAX_FILE_NAME).join('') || 'file';
}

function cleanMimeType(raw) {
  const type = String(raw || '').split(';')[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type) && type.length <= 100
    ? type
    : 'application/octet-stream';
}

function contentDisposition(kind, name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function receiveFile(req, dest) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > MAX_FILE) {
      reject(new auth.AuthError(413, 'Files are limited to 50 MB.'));
      return;
    }
    const out = fs.createWriteStream(dest, { flags: 'wx' });
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      req.unpipe(out);
      out.destroy();
      fs.rm(dest, { force: true }, () => {});
      reject(err);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_FILE) fail(new auth.AuthError(413, 'Files are limited to 50 MB.'));
    });
    req.on('error', fail);
    req.on('close', () => {
      if (!req.complete) fail(new auth.AuthError(400, 'Upload was interrupted.'));
    });
    out.on('error', fail);
    out.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve(size);
    });
    req.pipe(out);
  });
}

const uploadTimes = new Map();

function uploadAllowed(userId) {
  const now = Date.now();
  const times = (uploadTimes.get(userId) || []).filter((t) => now - t < UPLOAD_WINDOW_MS);
  if (times.length >= UPLOAD_MAX) {
    uploadTimes.set(userId, times);
    return false;
  }
  times.push(now);
  uploadTimes.set(userId, times);
  return true;
}

async function handleUpload(req, res, me) {
  if (!uploadAllowed(me.id)) {
    res.setHeader('Connection', 'close');
    return sendJson(res, 429, { error: 'Slow down a little — too many uploads at once.' });
  }
  const name = cleanFileName(new URL(req.url, 'http://x').searchParams.get('name'));
  const type = cleanMimeType(req.headers['content-type']);
  const fileId = crypto.randomUUID();
  const dest = uploadPath(fileId);
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });

  let size;
  try {
    size = await receiveFile(req, dest);
  } catch (err) {
    // Stop the client from streaming the rest of an oversized body.
    res.setHeader('Connection', 'close');
    throw err;
  }
  const current = auth.findById(me.id);
  if (!size || !current || current.disabled) {
    removeUpload(fileId);
    return sendJson(res, size ? 401 : 400, { error: size ? 'Not signed in.' : 'That file is empty.' });
  }
  const note = {
    id: crypto.randomUUID(),
    authorId: me.id,
    author: me.username,
    text: '',
    file: { id: fileId, name, size, type },
    ts: Date.now(),
  };
  addNote(note);
  return sendJson(res, 201, { note });
}

function serveUpload(req, res, fileId, download) {
  const note = notes.find((n) => n.file && n.file.id === fileId);
  if (!note) return sendJson(res, 404, { error: 'File not found.' });
  const { name, type } = note.file;
  const filePath = uploadPath(fileId);
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) return sendJson(res, 404, { error: 'File not found.' });
    const inline = !download && INLINE_TYPES.has(type);
    res.writeHead(200, {
      'Content-Type': inline ? type : 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', name),
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });
}

// ---------- HTTP helpers ----------

function parseCookies(header) {
  const out = new Map();
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    if (!key || out.has(key)) continue;
    try {
      out.set(key, decodeURIComponent(part.slice(i + 1).trim()));
    } catch {
      /* ignore malformed cookie */
    }
  }
  return out;
}

function sessionFromReq(req) {
  return auth.resolveSession(parseCookies(req.headers.cookie).get(COOKIE_NAME));
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsedOrigin = new URL(origin);
    return parsedOrigin.host === req.headers.host || CORS_ORIGINS.has(parsedOrigin.origin);
  } catch {
    return false;
  }
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const allowedOrigin = new URL(origin).origin;
    if (!CORS_ORIGINS.has(allowedOrigin)) return false;
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
    return true;
  } catch {
    return false;
  }
}

function isSecure(req) {
  return COOKIE_SECURE || !!req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
}

function setSessionCookie(req, res, token) {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(auth.SESSION_TTL_MS / 1000)}`,
  ];
  if (isSecure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > MAX_BODY) {
      reject(new auth.AuthError(413, 'Request too large.'));
      return;
    }
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) tooBig = true;
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooBig) return reject(new auth.AuthError(413, 'Request too large.'));
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const value = raw ? JSON.parse(raw) : {};
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        resolve(value);
      } catch {
        reject(new auth.AuthError(400, 'Invalid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

// ---------- Login throttling ----------

const loginFailures = new Map();

function loginBlocked(ip) {
  const f = loginFailures.get(ip);
  if (!f) return false;
  if (Date.now() > f.reset) {
    loginFailures.delete(ip);
    return false;
  }
  return f.count >= LOGIN_MAX_FAILURES;
}

function noteLoginFailure(ip) {
  const now = Date.now();
  const f = loginFailures.get(ip);
  if (!f || now > f.reset) loginFailures.set(ip, { count: 1, reset: now + LOGIN_WINDOW_MS });
  else f.count++;
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const [a, b] = address.split('.').map(Number);
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0)
    );
  }
  if (family !== 6) return false;
  const first = parseInt(address.split(':')[0] || '0', 16);
  return first >= 0x2000 && first <= 0x3fff &&
    !address.toLowerCase().startsWith('2001:db8:') &&
    !address.toLowerCase().startsWith('2001:0:');
}

async function lookupPublicAddress(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  const family = net.isIP(host);
  let addresses;
  if (family) {
    addresses = [{ address: host, family }];
  } else {
    addresses = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('DNS lookup timed out.')), 3000);
      dns.promises.lookup(host, { all: true, verbatim: true }).then(
        (result) => { clearTimeout(timer); resolve(result); },
        (err) => { clearTimeout(timer); reject(err); },
      );
    });
  }
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new Error('The destination is not public.');
  }
  return addresses[0];
}

async function fetchPreviewHtml(rawUrl, redirects = 0) {
  const url = new URL(rawUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Unsupported URL.');
  }
  if (url.port && Number(url.port) !== (url.protocol === 'https:' ? 443 : 80)) {
    throw new Error('Unsupported port.');
  }
  url.hash = '';
  const resolved = await lookupPublicAddress(url.hostname);
  const transport = url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = transport.request({
      protocol: url.protocol,
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'NotebookLinkPreview/1.0' },
      agent: false,
      lookup: (_host, options, callback) => {
        const answer = { address: resolved.address, family: resolved.family };
        if (options && options.all) callback(null, [answer]);
        else callback(null, answer.address, answer.family);
      },
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        const location = res.headers.location;
        res.resume();
        if (!location || redirects >= 3) return reject(new Error('Too many redirects.'));
        try {
          resolve(fetchPreviewHtml(new URL(location, url).href, redirects + 1));
        } catch (err) {
          reject(err);
        }
        return;
      }
      if (res.statusCode < 200 || res.statusCode >= 300 ||
          !/^text\/(html|xhtml)/i.test(String(res.headers['content-type'] || ''))) {
        res.resume();
        reject(new Error('The destination did not return an HTML page.'));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 512 * 1024) {
          req.destroy(new Error('The page is too large.'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('The request timed out.')), 7000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end();
  });
}

function decodeHtml(value) {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

function readPreviewMetadata(html, url) {
  const metadata = new Map();
  for (const tag of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = new Map();
    for (const attr of tag[0].matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      attrs.set(attr[1].toLowerCase(), attr[2] ?? attr[3] ?? attr[4] ?? '');
    }
    const key = (attrs.get('property') || attrs.get('name') || '').toLowerCase();
    if (key && attrs.has('content')) metadata.set(key, attrs.get('content'));
  }
  const titleTag = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] || '';
  const title = decodeHtml(metadata.get('og:title') || metadata.get('twitter:title') || titleTag);
  const description = decodeHtml(
    metadata.get('og:description') || metadata.get('twitter:description') || metadata.get('description') || '',
  );
  return {
    title: [...(title || url.hostname)].slice(0, 180).join(''),
    description: [...description].slice(0, 300).join(''),
    site: [...decodeHtml(metadata.get('og:site_name') || url.hostname)].slice(0, 80).join(''),
  };
}

const previewRequests = new Map();

async function getLinkPreview(req, res, me, urlText) {
  if (me.role !== 'admin') return sendJson(res, 403, { error: 'Only admins can load link previews.' });
  if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Cross-origin request blocked.' });
  const now = Date.now();
  const requests = (previewRequests.get(me.id) || []).filter((time) => now - time < PREVIEW_WINDOW_MS);
  if (requests.length >= PREVIEW_MAX) {
    previewRequests.set(me.id, requests);
    return sendJson(res, 429, { error: 'Too many link previews. Try again shortly.' });
  }
  requests.push(now);
  previewRequests.set(me.id, requests);
  if (previewRequests.size > 1000) {
    for (const [userId, times] of previewRequests) {
      if (!times.some((time) => now - time < PREVIEW_WINDOW_MS)) previewRequests.delete(userId);
    }
  }

  let url;
  try {
    if (typeof urlText !== 'string' || urlText.length > 2000) throw new Error();
    url = new URL(urlText);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
    const html = await fetchPreviewHtml(url.href);
    return sendJson(res, 200, readPreviewMetadata(html, url));
  } catch {
    return sendJson(res, 502, { error: 'A preview could not be loaded for this link.' });
  }
}

// ---------- API ----------

async function handleApi(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Cross-origin request blocked.' });
    const isUpload = req.method === 'POST' && pathname === '/api/files';
    if (!isUpload && !String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      return sendJson(res, 415, { error: 'Expected JSON.' });
    }
  }

  const ip = req.socket.remoteAddress || '';
  const session = sessionFromReq(req);
  const route = `${req.method} ${pathname}`;

  if (route === 'POST /api/login') {
    if (loginBlocked(ip)) {
      return sendJson(res, 429, { error: 'Too many failed attempts. Try again in a few minutes.' });
    }
    const body = await readJsonBody(req);
    const user = await auth.authenticate(body.username, body.password);
    if (!user) {
      noteLoginFailure(ip);
      return sendJson(res, 401, { error: 'Wrong username or password.' });
    }
    loginFailures.delete(ip);
    if (session) auth.deleteSession(session.id);
    const { token } = auth.createSession(user.id);
    setSessionCookie(req, res, token);
    return sendJson(res, 200, { user: auth.publicUser(user) });
  }

  if (route === 'POST /api/logout') {
    if (session) {
      auth.deleteSession(session.id);
      closeSockets((ws) => ws.sessionId === session.id, 'signed-out');
    }
    clearSessionCookie(res);
    return sendJson(res, 200, { ok: true });
  }

  if (!session) return sendJson(res, 401, { error: 'Not signed in.' });
  const me = session.user;

  if (route === 'GET /api/me') return sendJson(res, 200, { user: auth.publicUser(me) });
  if (req.method === 'GET' && pathname === '/api/link-preview') {
    return getLinkPreview(req, res, me, new URL(req.url, 'http://x').searchParams.get('url'));
  }

  if (route === 'POST /api/me/password') {
    if (loginBlocked(ip)) {
      return sendJson(res, 429, { error: 'Too many failed attempts. Try again in a few minutes.' });
    }
    const body = await readJsonBody(req);
    const current = typeof body.currentPassword === 'string' ? body.currentPassword.slice(0, auth.PASSWORD_MAX) : '';
    if (!(await auth.verifyPassword(current, me.passwordHash))) {
      noteLoginFailure(ip);
      return sendJson(res, 400, { error: 'Your current password is incorrect.' });
    }
    if (body.newPassword === current) {
      return sendJson(res, 400, { error: 'Choose a password that differs from the current one.' });
    }
    await auth.setPassword(me, body.newPassword, { mustChangePassword: false });
    auth.revokeUserSessions(me.id, session.id);
    closeSockets((ws) => ws.userId === me.id && ws.sessionId !== session.id, 'password-changed');
    return sendJson(res, 200, { user: auth.publicUser(me) });
  }

  if (me.mustChangePassword) return sendJson(res, 403, { error: 'Change your password first.' });

  if (route === 'POST /api/files') return handleUpload(req, res, me);

  const fileMatch = pathname.match(/^\/api\/files\/([0-9a-f-]{36})$/);
  if (fileMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    return serveUpload(req, res, fileMatch[1], new URL(req.url, 'http://x').searchParams.has('download'));
  }

  if (me.role !== 'admin') return sendJson(res, 403, { error: 'Only admins can manage users.' });

  if (route === 'GET /api/users') return sendJson(res, 200, { users: auth.listUsers() });

  if (route === 'POST /api/users') {
    const body = await readJsonBody(req);
    const password = body.password ? body.password : auth.generatePassword();
    const user = await auth.createUser({
      username: typeof body.username === 'string' ? body.username.trim() : body.username,
      password,
      role: body.role || 'user',
      mustChangePassword: true,
      createdBy: me.username,
    });
    return sendJson(res, 201, { user: auth.publicUser(user), password });
  }

  const match = pathname.match(/^\/api\/users\/([0-9a-f-]{36})(\/reset-password)?$/);
  if (match) {
    const target = auth.findById(match[1]);
    if (!target) return sendJson(res, 404, { error: 'User not found.' });
    const isSelf = target.id === me.id;

    if (match[2] && req.method === 'POST') {
      if (isSelf) return sendJson(res, 400, { error: 'Use “Password” in the sidebar to change your own password.' });
      const body = await readJsonBody(req);
      const password = body.password ? body.password : auth.generatePassword();
      await auth.setPassword(target, password, { mustChangePassword: true });
      auth.revokeUserSessions(target.id);
      closeSockets((ws) => ws.userId === target.id, 'password-reset');
      return sendJson(res, 200, { user: auth.publicUser(target), password });
    }

    if (!match[2] && req.method === 'PATCH') {
      if (isSelf) return sendJson(res, 400, { error: 'You can’t change your own role or status.' });
      const body = await readJsonBody(req);
      const changes = {};
      if ('role' in body) changes.role = body.role;
      if ('disabled' in body) changes.disabled = body.disabled === true;
      auth.updateUser(target, changes);
      if (target.disabled) {
        auth.revokeUserSessions(target.id);
        closeSockets((ws) => ws.userId === target.id, 'account-disabled');
      } else {
        notifyUser(target);
      }
      return sendJson(res, 200, { user: auth.publicUser(target) });
    }

    if (!match[2] && req.method === 'DELETE') {
      if (isSelf) return sendJson(res, 400, { error: 'You can’t delete your own account.' });
      auth.deleteUser(target);
      closeSockets((ws) => ws.userId === target.id, 'account-removed');
      return sendJson(res, 200, { ok: true });
    }
  }

  return sendJson(res, 404, { error: 'Not found.' });
}

// ---------- Static files ----------

function serveStatic(req, res, urlPath) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    const host = req.headers.host || '';
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': [
        "default-src 'self'",
        "style-src 'self' https://fonts.googleapis.com",
        'font-src https://fonts.gstatic.com',
        "img-src 'self' data:",
        `connect-src 'self' ws://${host} wss://${host}`,
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self'",
      ].join('; '),
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

const server = http.createServer(async (req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (urlPath === '/api' || urlPath.startsWith('/api/')) {
    const corsAllowed = setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      if (!corsAllowed) return sendJson(res, 403, { error: 'Cross-origin request blocked.' });
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600',
      });
      res.end();
      return;
    }
    try {
      await handleApi(req, res, urlPath);
    } catch (err) {
      if (err instanceof auth.AuthError) {
        sendJson(res, err.status, { error: err.message });
      } else {
        console.error(err);
        if (!res.headersSent) sendJson(res, 500, { error: 'Something went wrong.' });
      }
    }
    return;
  }
  serveStatic(req, res, urlPath);
});
// Allow slow connections enough time to finish a 50 MB upload.
server.requestTimeout = 30 * 60 * 1000;

// ---------- WebSocket ----------

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const reject = (status) => {
    socket.write(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };
  let pathname = '';
  try {
    pathname = new URL(req.url, 'http://x').pathname;
  } catch {
    /* handled below */
  }
  if (pathname !== '/ws') return reject(404);
  if (!sameOrigin(req)) return reject(403);
  const session = sessionFromReq(req);
  if (!session || session.user.mustChangePassword) return reject(401);

  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.userId = session.user.id;
    ws.sessionId = session.id;
    ws.user = session.user.username;
    wss.emit('connection', ws);
  });
});

function send(ws, msg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(msg, except, canReceive) {
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client !== except && client.readyState === WebSocket.OPEN && client.userId &&
        (!canReceive || canReceive(client))) client.send(data);
  }
}

// Close codes in the 4000 range tell the browser to stop reconnecting and show the sign-in screen.
function closeSockets(predicate, reason) {
  for (const ws of wss.clients) {
    if (ws.userId && predicate(ws)) ws.close(4001, reason);
  }
}

function notifyUser(user) {
  for (const ws of wss.clients) {
    if (ws.userId === user.id) send(ws, { type: 'me', user: auth.publicUser(user) });
  }
}

function onlineUsers() {
  const names = new Set();
  for (const client of wss.clients) if (client.userId) names.add(client.user);
  return [...names].sort((a, b) => a.localeCompare(b));
}

function socketsFor(userId) {
  let n = 0;
  for (const client of wss.clients) if (client.userId === userId) n++;
  return n;
}

function systemNote(text) {
  addNote(
    { id: crypto.randomUUID(), system: true, adminOnly: true, text, ts: Date.now() },
    (client) => auth.findById(client.userId)?.role === 'admin',
  );
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.sent = [];
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  const user = auth.findById(ws.userId);
  const visibleNotes = user.role === 'admin'
    ? notes
    : notes.filter((note) => !note.adminOnly &&
      !(note.system && /(?:opened|closed) the notebook$/.test(note.text)));
  send(ws, { type: 'welcome', user: auth.publicUser(user), notes: visibleNotes, users: onlineUsers() });
  broadcast({ type: 'presence', users: onlineUsers() });
  if (socketsFor(ws.userId) === 1) systemNote(`${ws.user} opened the notebook`);

  ws.on('message', (raw) => {
    const current = auth.findById(ws.userId);
    if (!current || current.disabled) {
      ws.close(4001, 'session-revoked');
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'delete-note') {
      if (current.role !== 'admin') {
        send(ws, { type: 'note-delete-error', id: msg.id, message: 'Only admins can delete messages.' });
        return;
      }
      if (typeof msg.id !== 'string') {
        send(ws, { type: 'note-delete-error', id: '', message: 'That message could not be deleted.' });
        return;
      }
      const index = notes.findIndex((note) => note.id === msg.id && !note.system);
      if (index < 0) {
        send(ws, { type: 'note-delete-error', id: msg.id, message: 'That message no longer exists.' });
        return;
      }
      const [deleted] = notes.splice(index, 1);
      if (deleted.file) removeUpload(deleted.file.id);
      scheduleSave();
      broadcast({ type: 'note-deleted', id: deleted.id });
      return;
    }

    if (msg.type === 'note') {
      const text = typeof msg.text === 'string' ? msg.text.replace(/\r\n/g, '\n').trim() : '';
      if (!text) return;
      if (text.length > MAX_TEXT) {
        send(ws, { type: 'error', message: `Notes are limited to ${MAX_TEXT} characters.` });
        return;
      }
      const now = Date.now();
      ws.sent = ws.sent.filter((t) => now - t < RATE_WINDOW_MS);
      if (ws.sent.length >= RATE_MAX) {
        send(ws, { type: 'error', message: 'Slow down a little — too many notes at once.' });
        return;
      }
      ws.sent.push(now);
      addNote({ id: crypto.randomUUID(), authorId: ws.userId, author: ws.user, text, ts: now });
      return;
    }

    if (msg.type === 'typing') {
      broadcast({ type: 'typing', name: ws.user }, ws);
    }
  });

  ws.on('close', () => {
    const { userId, user: name } = ws;
    ws.userId = null;
    broadcast({ type: 'presence', users: onlineUsers() });
    if (socketsFor(userId) === 0) systemNote(`${name} closed the notebook`);
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [ip, f] of loginFailures) if (now > f.reset) loginFailures.delete(ip);
  for (const [id, times] of uploadTimes) {
    if (!times.some((t) => now - t < UPLOAD_WINDOW_MS)) uploadTimes.delete(id);
  }
  auth.pruneSessions();
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

// ---------- Startup ----------

async function bootstrapAdmin() {
  if (auth.userCount() > 0) return;
  const username = process.env.ADMIN_USERNAME || 'admin';
  const fromEnv = !!process.env.ADMIN_PASSWORD;
  const password = process.env.ADMIN_PASSWORD || auth.generatePassword();
  await auth.createUser({ username, password, role: 'admin', mustChangePassword: !fromEnv, createdBy: 'system' });
  console.log('\n  No users found — created the first admin account.');
  console.log('    username: [configured]');
  if (!fromEnv) {
    console.log('    password: [REDACTED - not logged]');
    console.log('  You will be asked to choose a new password on first sign-in.\n');
  }
}

function shutdown() {
  if (saveTimer) saveNotesNow();
  auth.flush();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

pruneUploads();

bootstrapAdmin()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`Shared notebook running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to start:', err.message);
    process.exit(1);
  });

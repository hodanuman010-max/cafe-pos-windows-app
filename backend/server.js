const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { PosDatabase } = require('./db');
const { buildEscpos } = require('./escpos');
const { resolveWindowsPrinter, printWindowsRaw } = require('./winprint');

const SERVER_BUILD = '2026-12-22-win-app-v1';
const SESSION_COOKIE = 'cgs_pos_session';
const MAX_STATE_BYTES = 200 * 1024 * 1024;
const MAX_PRINT_BYTES = 2 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(`Payload exceeds ${maxBytes} byte limit.`);
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Invalid JSON payload.');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function createPosServer({
  dataDir,
  rendererDir,
  port = 0,
  printerOverride = null,
  getElectronPrinters = null,
  silentFallbackPrint = null,
  skipListen = false,
}) {
  const db = await new PosDatabase(dataDir).init();
  const logoPath = path.join(rendererDir, 'good-samaritans-logo.png');

  const handleRequest = async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();
    const clientIp = req.socket?.remoteAddress || '127.0.0.1';

    try {
      // Static files in rendererDir
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(rendererDir, safeRel);
        if (!resolved.startsWith(path.resolve(rendererDir)) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const ext = path.extname(resolved).toLowerCase();
        const content = fs.readFileSync(resolved);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Content-Length': content.length,
          'Cache-Control': 'no-store',
        });
        res.end(content);
        return;
      }

      if (method === 'GET' && pathname === '/api/print/status') {
        const isWin = process.platform === 'win32';
        const resolved = printerOverride
          ? { printer: await printerOverride.getDefault(), source: 'override', printers: [] }
          : await resolveWindowsPrinter(getElectronPrinters);
        return sendJson(res, 200, {
          direct: isWin,
          printer: resolved.printer,
          source: resolved.source,
          printers: resolved.printers,
          mode: isWin ? 'windows-escpos' : 'browser',
          build: SERVER_BUILD,
          dbPath: db.dbPath,
        });
      }

      if (method === 'GET' && pathname === '/api/auth/status') {
        return sendJson(res, 200, {
          authenticated: true,
          role: 'Admin',
          configuredRoles: db.getConfiguredRoles(),
          authRequired: false,
          build: SERVER_BUILD,
        });
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readBody(req, 64 * 1024);
        const out = db.attemptLogin(clientIp, body.role, body.passcode);
        if (!out.ok) return sendJson(res, out.status, { error: out.error });
        const cookie = `${SESSION_COOKIE}=${encodeURIComponent(out.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${out.ttlSec}`;
        return sendJson(res, 200, { ok: true, role: out.role, expiresAt: out.expiresAt }, { 'Set-Cookie': cookie });
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const cookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
      }

      if (method === 'POST' && pathname === '/api/auth/passcodes') {
        const cookies = parseCookies(req.headers.cookie);
        const session = db.verifySessionToken(cookies[SESSION_COOKIE]);
        if (!session) return sendJson(res, 401, { error: 'Authentication required.' });
        if (session.role !== 'Admin') return sendJson(res, 403, { error: 'Only Admin can update POS passcodes.' });
        const body = await readBody(req, 64 * 1024);
        const out = db.updatePasscode(body);
        if (!out.ok) return sendJson(res, out.status, { error: out.error });
        const extra = out.token
          ? { 'Set-Cookie': `${SESSION_COOKIE}=${encodeURIComponent(out.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${out.ttlSec}` }
          : {};
        return sendJson(res, 200, { ok: true, configuredRoles: out.configuredRoles }, extra);
      }

      if (pathname === '/api/state') {
        if (method === 'GET') {
          const payload = db.loadState();
          return sendJson(res, 200, payload);
        }
        if (method === 'PUT') {
          const state = await readBody(req, MAX_STATE_BYTES);
          if (!state || typeof state !== 'object' || !Array.isArray(state.tables)) {
            return sendJson(res, 400, { error: 'Invalid POS state.' });
          }
          await db.saveState(state);
          return sendJson(res, 200, {
            ok: true,
            savedAt: new Date().toISOString(),
            revision: Number(state.stateRevision || 0),
            counts: {
              bills: Array.isArray(state.bills) ? state.bills.length : 0,
              orders: Array.isArray(state.orders) ? state.orders.length : 0,
              kots: Array.isArray(state.kots) ? state.kots.length : 0,
            },
          });
        }
      }

      if (method === 'POST' && pathname === '/api/print') {
        const isWin = process.platform === 'win32' || Boolean(printerOverride) || typeof silentFallbackPrint === 'function';
        if (!isWin) {
          return sendJson(res, 501, {
            supported: false,
            error: 'Direct USB receipt printing requires Windows.',
          });
        }
        const payload = await readBody(req, MAX_PRINT_BYTES);
        const kind = payload.kind;
        if (!['bill', 'kot'].includes(kind)) return sendJson(res, 400, { error: 'Unknown receipt type.' });
        const resolved = printerOverride
          ? { printer: await printerOverride.getDefault(), source: 'override' }
          : await resolveWindowsPrinter(getElectronPrinters);
        const printer = resolved.printer;
        if (!printer && typeof silentFallbackPrint !== 'function') {
          return sendJson(res, 409, {
            error: 'No Windows printer detected. Connect your printer in Windows Settings and try again.',
          });
        }
        try {
          const escpos = buildEscpos(payload, kind, logoPath);
          const job = printerOverride
            ? await printerOverride.printRaw(escpos, printer)
            : await printWindowsRaw(escpos, printer);
          return sendJson(res, 200, { ok: true, printer, job, source: resolved.source, mode: 'windows-escpos' });
        } catch (rawErr) {
          if (typeof silentFallbackPrint === 'function') {
            const fallback = await silentFallbackPrint({ kind, payload, printer, logoPath });
            return sendJson(res, 200, {
              ok: true,
              printer: (fallback && fallback.printer) || printer || 'Windows Printer',
              job: 0,
              source: resolved.source,
              mode: 'electron-silent',
              rawFallbackReason: rawErr.message,
            });
          }
          throw rawErr;
        }
      }

      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      const code = Number(err.statusCode || 500);
      sendJson(res, code, { error: err.message || 'Internal server error' });
    }
  };

  if (skipListen) {
    return {
      server: null,
      handleRequest,
      db,
      port: 0,
      url: 'http://127.0.0.1/',
      close: async () => {},
    };
  }

  const server = http.createServer(handleRequest);
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  return {
    server,
    handleRequest,
    db,
    port: address.port,
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

module.exports = { createPosServer, SERVER_BUILD };

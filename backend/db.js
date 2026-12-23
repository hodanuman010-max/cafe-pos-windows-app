const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VALID_ROLES = ['Admin', 'Manager', 'Cashier', 'Kitchen'];
const SESSION_TTL_SEC = 7 * 24 * 60 * 60;
const LOCKOUT_MAX_ATTEMPTS = 5;
const LOCKOUT_SEC = 300;
const PBKDF2_ITERATIONS = 120000;

function locateWasm() {
  const candidates = [
    path.join(process.resourcesPath || '', 'app.asar.unpacked', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
    path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return require.resolve('sql.js/dist/sql-wasm.wasm');
}

function hashPasscode(passcode, salt) {
  return crypto
    .pbkdf2Sync(String(passcode), String(salt), PBKDF2_ITERATIONS, 32, 'sha256')
    .toString('base64url');
}

function verifyPasscode(passcode, expectedHash, salt) {
  const actual = Buffer.from(hashPasscode(passcode, salt), 'utf8');
  const expected = Buffer.from(String(expectedHash || ''), 'utf8');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function signSession(role, authVersion, secret) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const payload = Buffer.from(JSON.stringify({ role, v: authVersion, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(token, secret, currentAuthVersion) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payload, sig] = token.split('.', 2);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig || '', 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (Number(parsed.exp || 0) < Math.floor(Date.now() / 1000)) return null;
    if (Number(parsed.v || 1) !== Number(currentAuthVersion)) return null;
    return parsed;
  } catch {
    return null;
  }
}

class PosDatabase {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, 'cafe_pos.sqlite3');
    this.backupDir = path.join(dataDir, 'backups');
    this.lastBackupDay = null;
    this.db = null;
    this.writeQueue = Promise.resolve();
  }

  async init() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const initSqlJs = require('sql.js');
    const wasmBinary = fs.readFileSync(locateWasm());
    const SQL = await initSqlJs({ wasmBinary });
    if (fs.existsSync(this.dbPath)) {
      const fileBuf = fs.readFileSync(this.dbPath);
      this.db = new SQL.Database(fileBuf);
    } else {
      this.db = new SQL.Database();
    }
    this._setupSchema();
    this._ensureDefaultAdmin();
    this._flushToDisk();
    return this;
  }

  _setupSchema() {
    this.db.run(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE IF NOT EXISTS app_snapshot(id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS app_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS auth_config(role TEXT PRIMARY KEY, passcode_hash TEXT NOT NULL, salt TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS auth_attempts(ip TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS dining_tables(id INTEGER PRIMARY KEY, status TEXT NOT NULL, capacity INTEGER NOT NULL, shape TEXT NOT NULL, order_id TEXT, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS menu_items(id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, price REAL NOT NULL, available INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, number TEXT NOT NULL, table_id INTEGER, status TEXT NOT NULL, created_at TEXT NOT NULL, paid INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS order_items(id TEXT PRIMARY KEY, order_id TEXT NOT NULL, menu_item_id TEXT, name TEXT NOT NULL, quantity REAL NOT NULL, unit_price REAL NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY, table_id INTEGER NOT NULL, guest_name TEXT NOT NULL, phone TEXT, reserved_at TEXT NOT NULL, guest_count INTEGER NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bills(id TEXT PRIMARY KEY, number TEXT NOT NULL, order_id TEXT NOT NULL, table_id INTEGER NOT NULL, created_at TEXT NOT NULL, subtotal REAL NOT NULL, tax REAL NOT NULL, total REAL NOT NULL, payment_method TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bill_items(id TEXT PRIMARY KEY, bill_id TEXT NOT NULL, menu_item_id TEXT, name TEXT NOT NULL, quantity REAL NOT NULL, unit_price REAL NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY, bill_id TEXT NOT NULL, order_id TEXT NOT NULL, method TEXT NOT NULL, amount REAL NOT NULL, paid_at TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kitchen_tickets(id TEXT PRIMARY KEY, number TEXT NOT NULL, order_id TEXT NOT NULL, table_id INTEGER NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ticket_items(id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, name TEXT NOT NULL, quantity REAL NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS customers(id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT, visits INTEGER NOT NULL, spent REAL NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS online_orders(id TEXT PRIMARY KEY, number TEXT NOT NULL, customer TEXT NOT NULL, channel TEXT NOT NULL, amount REAL NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS price_history(id TEXT PRIMARY KEY, item_id TEXT, item_name TEXT NOT NULL, price REAL NOT NULL, changed_at TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit_events(id TEXT PRIMARY KEY, created_at TEXT NOT NULL, staff TEXT NOT NULL, action TEXT NOT NULL, details TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at);
      CREATE INDEX IF NOT EXISTS idx_bills_created_at ON bills(created_at);
      CREATE INDEX IF NOT EXISTS idx_kots_created_at ON kitchen_tickets(created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_created_at ON audit_events(created_at);
      PRAGMA foreign_keys = ON;
    `);
  }

  _one(sql, params = []) {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params);
      return stmt.step() ? stmt.getAsObject() : null;
    } finally {
      stmt.free();
    }
  }

  _all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    const out = [];
    try {
      stmt.bind(params);
      while (stmt.step()) out.push(stmt.getAsObject());
      return out;
    } finally {
      stmt.free();
    }
  }

  _exec(sql, params = []) {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params);
      stmt.step();
    } finally {
      stmt.free();
    }
  }

  _flushToDisk() {
    const data = Buffer.from(this.db.export());
    const tmpPath = `${this.dbPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, this.dbPath);
  }

  _maybeDailyBackup(state) {
    if (!state || !['bills', 'orders', 'kots', 'reservations', 'online'].some((k) => Array.isArray(state[k]) && state[k].length)) {
      return;
    }
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (this.lastBackupDay === day) return;
    fs.mkdirSync(this.backupDir, { recursive: true });
    const target = path.join(this.backupDir, `cafe_pos_${day}.sqlite3`);
    if (!fs.existsSync(target) && fs.existsSync(this.dbPath)) {
      fs.copyFileSync(this.dbPath, target);
    }
    this.lastBackupDay = day;

    const cutoff = Date.now() - 400 * 86400000;
    const files = fs
      .readdirSync(this.backupDir)
      .filter((f) => /^cafe_pos_\d{4}-\d{2}-\d{2}\.sqlite3$/.test(f))
      .sort();
    const keepDaily = new Set(files.slice(-35));
    for (const f of files) {
      if (keepDaily.has(f)) continue;
      const dateStr = f.slice('cafe_pos_'.length, 'cafe_pos_YYYY-MM-DD'.length);
      const dt = new Date(`${dateStr}T00:00:00`);
      if (!Number.isNaN(dt.getTime()) && dt.getDate() === 1 && dt.getTime() >= cutoff) continue;
      try {
        fs.unlinkSync(path.join(this.backupDir, f));
      } catch {}
    }
  }

  _getSessionSecret() {
    const envSecret = String(process.env.POS_SESSION_SECRET || '').trim();
    if (envSecret) return envSecret;
    const row = this._one("SELECT value FROM app_meta WHERE key = 'local_session_secret'");
    if (row && row.value) return String(row.value);
    const secret = crypto.randomBytes(32).toString('hex');
    this._exec(
      "INSERT OR REPLACE INTO app_meta(key, value, updated_at) VALUES('local_session_secret', ?, CURRENT_TIMESTAMP)",
      [secret]
    );
    return secret;
  }

  _ensureDefaultAdmin() {
    const row = this._one("SELECT 1 AS ok FROM auth_config WHERE role = 'Admin'");
    if (row) return;
    const initial = String(process.env.POS_ADMIN_PASSCODE || '').trim() || '496441';
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPasscode(initial, salt);
    this._exec(
      "INSERT OR IGNORE INTO auth_config(role, passcode_hash, salt, updated_at) VALUES('Admin', ?, ?, CURRENT_TIMESTAMP)",
      [hash, salt]
    );
  }

  getAuthVersion() {
    const row = this._one("SELECT value FROM app_meta WHERE key = 'authVersion'");
    const v = row ? Number(row.value || 1) : 1;
    return Number.isFinite(v) && v >= 1 ? v : 1;
  }

  getConfiguredRoles() {
    this._ensureDefaultAdmin();
    const order = new Map(VALID_ROLES.map((r, idx) => [r, idx]));
    return this._all('SELECT role FROM auth_config')
      .map((r) => r.role)
      .sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99));
  }

  verifySessionToken(token) {
    return verifySession(token, this._getSessionSecret(), this.getAuthVersion());
  }

  attemptLogin(ip, reqRole, passcode) {
    const role = VALID_ROLES.includes(reqRole) ? reqRole : 'Admin';
    const code = String(passcode || '').trim();
    if (!code) return { ok: false, status: 400, error: 'Enter a passcode.' };
    const nowSec = Math.floor(Date.now() / 1000);
    const attempt = this._one('SELECT failures, locked_until FROM auth_attempts WHERE ip = ?', [ip]);
    if (attempt && Number(attempt.locked_until || 0) > nowSec) {
      const waitMin = Math.max(1, Math.ceil((Number(attempt.locked_until) - nowSec) / 60));
      return { ok: false, status: 429, error: `Too many failed attempts. Try again in ${waitMin} minute(s).` };
    }
    this._ensureDefaultAdmin();
    const user = this._one('SELECT passcode_hash, salt FROM auth_config WHERE role = ?', [role]);
    if (!user) {
      return { ok: false, status: 403, error: `No passcode configured for ${role}. Sign in as Admin or set a ${role} passcode in Settings.` };
    }
    if (!verifyPasscode(code, user.passcode_hash, user.salt)) {
      const failures = Number(attempt?.failures || 0) + 1;
      const lockedUntil = failures >= LOCKOUT_MAX_ATTEMPTS ? nowSec + LOCKOUT_SEC : 0;
      this._exec(
        'INSERT OR REPLACE INTO auth_attempts(ip, failures, locked_until, updated_at) VALUES(?, ?, ?, CURRENT_TIMESTAMP)',
        [ip, lockedUntil ? 0 : failures, lockedUntil]
      );
      this._flushToDisk();
      if (lockedUntil) {
        return { ok: false, status: 429, error: 'Too many incorrect passcodes. Login locked for 5 minutes.' };
      }
      return { ok: false, status: 401, error: `Incorrect passcode (${LOCKOUT_MAX_ATTEMPTS - failures} attempts remaining).` };
    }
    this._exec('DELETE FROM auth_attempts WHERE ip = ?', [ip]);
    const token = signSession(role, this.getAuthVersion(), this._getSessionSecret());
    this._flushToDisk();
    return {
      ok: true,
      status: 200,
      role,
      token,
      ttlSec: SESSION_TTL_SEC,
      expiresAt: new Date((nowSec + SESSION_TTL_SEC) * 1000).toISOString(),
    };
  }

  updatePasscode({ targetRole, currentAdminPasscode, newPasscode, remove }) {
    const role = String(targetRole || 'Admin').trim();
    if (!VALID_ROLES.includes(role)) return { ok: false, status: 400, error: 'Invalid role.' };
    const adminCode = String(currentAdminPasscode || '').trim();
    if (!adminCode) return { ok: false, status: 400, error: 'Enter the current Admin passcode.' };
    const adminRow = this._one("SELECT passcode_hash, salt FROM auth_config WHERE role = 'Admin'");
    if (!adminRow || !verifyPasscode(adminCode, adminRow.passcode_hash, adminRow.salt)) {
      return { ok: false, status: 401, error: 'Current Admin passcode is incorrect.' };
    }
    const nextVersion = this.getAuthVersion() + 1;
    if (remove) {
      if (role === 'Admin') return { ok: false, status: 400, error: 'The Admin passcode cannot be removed.' };
      this._exec('DELETE FROM auth_config WHERE role = ?', [role]);
      this._exec("INSERT OR REPLACE INTO app_meta(key, value, updated_at) VALUES('authVersion', ?, CURRENT_TIMESTAMP)", [String(nextVersion)]);
      const configuredRoles = this.getConfiguredRoles();
      this._flushToDisk();
      return { ok: true, status: 200, configuredRoles };
    }
    const nextCode = String(newPasscode || '').trim();
    if (nextCode.length < 4 || nextCode.length > 32) {
      return { ok: false, status: 400, error: 'Passcode must be 4 to 32 characters.' };
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPasscode(nextCode, salt);
    this._exec(
      'INSERT OR REPLACE INTO auth_config(role, passcode_hash, salt, updated_at) VALUES(?, ?, ?, CURRENT_TIMESTAMP)',
      [role, hash, salt]
    );
    this._exec("INSERT OR REPLACE INTO app_meta(key, value, updated_at) VALUES('authVersion', ?, CURRENT_TIMESTAMP)", [String(nextVersion)]);
    const configuredRoles = this.getConfiguredRoles();
    const token = signSession('Admin', nextVersion, this._getSessionSecret());
    this._flushToDisk();
    return { ok: true, status: 200, configuredRoles, token, ttlSec: SESSION_TTL_SEC };
  }

  loadState() {
    const row = this._one('SELECT payload FROM app_snapshot WHERE id = 1');
    return row ? JSON.parse(String(row.payload)) : null;
  }

  saveState(state) {
    this.writeQueue = this.writeQueue.then(() => {
      const dump = (v) => JSON.stringify(v);
      this.db.run('BEGIN TRANSACTION');
      try {
        const tablesToClear = [
          'ticket_items', 'kitchen_tickets', 'bill_items', 'payments', 'bills',
          'order_items', 'reservations', 'orders', 'dining_tables', 'menu_items',
          'customers', 'online_orders', 'price_history', 'audit_events',
        ];
        for (const t of tablesToClear) this.db.run(`DELETE FROM ${t}`);

        for (const x of state.tables || []) {
          this._exec(
            'INSERT OR REPLACE INTO dining_tables(id, status, capacity, shape, order_id, payload) VALUES(?,?,?,?,?,?)',
            [Number(x.id), x.status || 'available', Number(x.capacity || 2), x.shape || 'rect', x.orderId ?? null, dump(x)]
          );
        }
        for (const x of state.menu || []) {
          this._exec(
            'INSERT OR REPLACE INTO menu_items(id, name, category, price, available, payload) VALUES(?,?,?,?,?,?)',
            [String(x.id), x.name || '', x.category || 'Food', Number(x.price || 0), x.available !== false ? 1 : 0, dump(x)]
          );
        }
        for (const x of state.orders || []) {
          const oid = String(x.id || '');
          this._exec(
            'INSERT OR REPLACE INTO orders(id, number, table_id, status, created_at, paid, payload) VALUES(?,?,?,?,?,?,?)',
            [oid, String(x.number || oid), x.tableId ?? null, x.status || 'open', x.createdAt || '', x.paid ? 1 : 0, dump(x)]
          );
          (x.items || []).forEach((it, idx) => {
            const pk = `${oid}#${idx}#${it.id ?? idx}`;
            this._exec(
              'INSERT OR REPLACE INTO order_items(id, order_id, menu_item_id, name, quantity, unit_price, payload) VALUES(?,?,?,?,?,?,?)',
              [pk, oid, it.menuId ?? null, it.name || '', Number(it.qty || 1), Number(it.price || 0), dump(it)]
            );
          });
        }
        for (const x of state.reservations || []) {
          this._exec(
            'INSERT OR REPLACE INTO reservations(id, table_id, guest_name, phone, reserved_at, guest_count, status, payload) VALUES(?,?,?,?,?,?,?,?)',
            [String(x.id), Number(x.tableId || 0), x.name || '', x.phone ?? null, `${x.date || ''}T${x.time || ''}`, Number(x.guests || 1), x.status || 'reserved', dump(x)]
          );
        }
        for (const x of state.bills || []) {
          const bid = String(x.id || '');
          this._exec(
            'INSERT OR REPLACE INTO bills(id, number, order_id, table_id, created_at, subtotal, tax, total, payment_method, payload) VALUES(?,?,?,?,?,?,?,?,?,?)',
            [bid, String(x.number || bid), String(x.orderId || ''), Number(x.tableId || 0), x.createdAt || '', Number(x.sub || 0), Number(x.tax || 0), Number(x.grand || 0), x.paymentMethod || '', dump(x)]
          );
          (x.items || []).forEach((it, idx) => {
            const pk = `${bid}#${idx}#${it.id ?? idx}`;
            this._exec(
              'INSERT OR REPLACE INTO bill_items(id, bill_id, menu_item_id, name, quantity, unit_price, payload) VALUES(?,?,?,?,?,?,?)',
              [pk, bid, it.menuId ?? null, it.name || '', Number(it.qty || 1), Number(it.price || 0), dump(it)]
            );
          });
        }
        for (const x of state.payments || []) {
          this._exec(
            'INSERT OR REPLACE INTO payments(id, bill_id, order_id, method, amount, paid_at, status) VALUES(?,?,?,?,?,?,?)',
            [String(x.id), String(x.billId || ''), String(x.orderId || ''), x.method || '', Number(x.amount || 0), x.at || '', x.status || 'settled']
          );
        }
        for (const x of state.kots || []) {
          const kid = String(x.id || '');
          this._exec(
            'INSERT OR REPLACE INTO kitchen_tickets(id, number, order_id, table_id, created_at, status, payload) VALUES(?,?,?,?,?,?,?)',
            [kid, String(x.number || kid), String(x.orderId || ''), Number(x.tableId || 0), x.createdAt || '', x.status || 'queued', dump(x)]
          );
          (x.items || []).forEach((it, idx) => {
            const pk = `${kid}#${idx}#${it.lineId || it.id || idx}`;
            this._exec(
              'INSERT OR REPLACE INTO ticket_items(id, ticket_id, name, quantity, payload) VALUES(?,?,?,?,?)',
              [pk, kid, it.name || '', Number(it.qty || 1), dump(it)]
            );
          });
        }
        for (const x of state.customers || []) {
          this._exec(
            'INSERT OR REPLACE INTO customers(id, name, phone, visits, spent, payload) VALUES(?,?,?,?,?,?)',
            [String(x.id), x.name || '', x.phone ?? null, Number(x.visits || 0), Number(x.spent || 0), dump(x)]
          );
        }
        for (const x of state.online || []) {
          this._exec(
            'INSERT OR REPLACE INTO online_orders(id, number, customer, channel, amount, status, created_at, payload) VALUES(?,?,?,?,?,?,?,?)',
            [String(x.id), x.number || '', x.customer || '', x.channel || '', Number(x.amount || 0), x.status || 'new', x.at || '', dump(x)]
          );
        }
        for (const x of state.priceHistory || []) {
          this._exec(
            'INSERT OR REPLACE INTO price_history(id, item_id, item_name, price, changed_at, payload) VALUES(?,?,?,?,?,?)',
            [String(x.id), x.itemId ?? null, x.name || '', Number(x.price || 0), x.at || '', dump(x)]
          );
        }
        for (const x of state.audit || []) {
          this._exec(
            'INSERT OR REPLACE INTO audit_events(id, created_at, staff, action, details) VALUES(?,?,?,?,?)',
            [String(x.id), x.at || '', x.by || '', x.action || '', x.detail || '']
          );
        }
        this._exec(
          'INSERT OR REPLACE INTO app_snapshot(id, payload, updated_at) VALUES(1, ?, CURRENT_TIMESTAMP)',
          [dump(state)]
        );
        this.db.run('COMMIT');
      } catch (err) {
        try {
          this.db.run('ROLLBACK');
        } catch {}
        throw err;
      }
      this._flushToDisk();
      try {
        this._maybeDailyBackup(state);
      } catch {}
    });
    return this.writeQueue;
  }
}

module.exports = { PosDatabase, VALID_ROLES };

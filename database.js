const path = require('path');
const fs = require('fs');

const defaultSettings = {
  admin_password: '1103', // 🔐 Senha solicitada pelo usuário
  whatsapp_number: '5516997655257',
  phone_landline: '5516997655257',
  address: 'Av. Washington Luiz, 2102 - Jardim Paulista, Pres. Prudente - SP, 19023-450',
  city: 'Presidente Prudente',
  state: 'SP',
  company_name: 'FLINN iPhones'
};

// Data e hora oficial de Brasília (America/Sao_Paulo, UTC-3)
function getBrasiliaTimestamp() {
  const d = new Date();
  return d.toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' });
}

// Limpa DATABASE_URL caso venha com "psql '...'", aspas ou espaços extras
function sanitizeDatabaseUrl(rawUrl) {
  if (!rawUrl) return '';
  let cleaned = String(rawUrl).trim();
  cleaned = cleaned.replace(/^psql\s+/i, '').trim();
  cleaned = cleaned.replace(/^['"]|['"]$/g, '').trim();
  return cleaned;
}

// Remove sslmode/channel_binding da query string para o pg@8.23+ não sobrescrever ssl:{rejectUnauthorized:false} na Neon
function buildPgConfig(cleanUrl) {
  const isLocal = cleanUrl.includes('localhost') || cleanUrl.includes('127.0.0.1');
  let connectionString = cleanUrl;
  try {
    const parsed = new URL(cleanUrl);
    parsed.searchParams.delete('sslmode');
    parsed.searchParams.delete('channel_binding');
    connectionString = parsed.toString();
  } catch (e) {
    connectionString = cleanUrl
      .replace(/([?&])(sslmode|channel_binding)=[^&]*/gi, '$1')
      .replace(/[?&]+$/, '')
      .replace(/\?&/, '?');
  }
  return {
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 20000,
    connectionTimeoutMillis: 15000
  };
}

let isPostgres = false;
let isSqlite = false;
let isJson = false;

let pgPool = null;
let sqliteDb = null;
let jsonFilePath = null;

let pgInitialized = false;
let pgInitPromise = null;
let lastDbError = null;

const databaseUrl = sanitizeDatabaseUrl(process.env.DATABASE_URL || '');

if (databaseUrl && (databaseUrl.startsWith('postgres://') || databaseUrl.startsWith('postgresql://'))) {
  isPostgres = true;
  const { Pool } = require('pg');
  pgPool = new Pool(buildPgConfig(databaseUrl));

  // Evita crash do Node.js quando a Neon suspende conexões ociosas após 5 min
  pgPool.on('error', (err) => {
    lastDbError = err.message;
    console.error('⚠️ [PostgreSQL Pool] Conexão ociosa encerrada (reconectará na próxima consulta):', err.message);
  });

  console.log('📦 [Servidor] Conectado ao banco de dados PostgreSQL na nuvem (Neon / Render).');
} else {
  try {
    const Database = require('better-sqlite3');
    const dataDir = path.join(__dirname, 'data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    sqliteDb = new Database(path.join(dataDir, 'logistica.db'));
    sqliteDb.pragma('journal_mode = WAL');
    isSqlite = true;
    console.log('📁 [Servidor] Utilizando banco de dados local SQLite (data/logistica.db).');
  } catch (err) {
    console.warn('⚠️ [Servidor] better-sqlite3 não disponível. Utilizando persistência JSON (data/orders.json).');
    isJson = true;
    const dataDir = path.join(__dirname, 'data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    jsonFilePath = path.join(dataDir, 'orders.json');
    if (!fs.existsSync(jsonFilePath)) {
      fs.writeFileSync(jsonFilePath, JSON.stringify({ settings: defaultSettings, orders: [], checkpoints: [] }, null, 2));
    }
  }
}

// Execução resiliente para Neon Serverless (tenta novamente 1x se o banco acordou da hibernação)
function isTransientPgError(err) {
  if (!err) return false;
  const code = err.code || '';
  const msg = String(err.message || '').toLowerCase();
  return (
    ['57P01', '57P02', '57P03', '08003', '08006', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(code) ||
    msg.includes('connection terminated') ||
    msg.includes('client has encountered a connection error') ||
    msg.includes('socket hang up') ||
    msg.includes('terminating connection')
  );
}

async function pgQuery(text, params = []) {
  try {
    const res = await pgPool.query(text, params);
    lastDbError = null;
    return res;
  } catch (err) {
    if (isTransientPgError(err)) {
      console.warn('🔄 [PostgreSQL] Reconectando após pausa da nuvem (Neon)...');
      const res = await pgPool.query(text, params);
      lastDbError = null;
      return res;
    }
    lastDbError = err.message;
    throw err;
  }
}

// Helpers para JSON fallback
function readJsonDb() {
  try {
    const raw = fs.readFileSync(jsonFilePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { settings: { ...defaultSettings }, orders: [], checkpoints: [] };
    }
    if (!parsed.settings || typeof parsed.settings !== 'object') parsed.settings = { ...defaultSettings };
    if (!Array.isArray(parsed.orders)) parsed.orders = [];
    if (!Array.isArray(parsed.checkpoints)) parsed.checkpoints = [];
    return parsed;
  } catch (e) {
    return { settings: { ...defaultSettings }, orders: [], checkpoints: [] };
  }
}

function writeJsonDb(data) {
  try {
    const dataDir = path.dirname(jsonFilePath);
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    fs.writeFileSync(jsonFilePath, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('Erro ao escrever no banco JSON:', e);
    throw e;
  }
}

// Garante tabelas criadas no PostgreSQL antes de qualquer consulta (com retry automático se falhar no boot!)
async function ensurePgReady() {
  if (!isPostgres || pgInitialized) return;
  if (!pgInitPromise) {
    pgInitPromise = (async () => {
      await pgQuery(`
        CREATE TABLE IF NOT EXISTS settings (
          key VARCHAR(255) PRIMARY KEY,
          value TEXT NOT NULL
        )
      `);

      await pgQuery(`
        CREATE TABLE IF NOT EXISTS orders (
          id SERIAL PRIMARY KEY,
          tracking_code TEXT UNIQUE NOT NULL,
          customer_name TEXT NOT NULL,
          customer_phone TEXT NOT NULL DEFAULT '',
          address TEXT NOT NULL,
          number TEXT DEFAULT '',
          complement TEXT DEFAULT '',
          neighborhood TEXT DEFAULT '',
          city TEXT NOT NULL,
          state TEXT NOT NULL,
          cep TEXT NOT NULL,
          items_description TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT 'Objeto postado',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);

      await pgQuery(`
        CREATE TABLE IF NOT EXISTS tracking_checkpoints (
          id SERIAL PRIMARY KEY,
          order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
          status TEXT NOT NULL,
          description TEXT NOT NULL,
          location TEXT NOT NULL,
          timestamp TEXT NOT NULL
        )
      `);

      // Garante que tabelas antigas com VARCHAR(10) em state não estouram o tamanho
      try {
        await pgQuery(`ALTER TABLE orders ALTER COLUMN state TYPE TEXT`);
        await pgQuery(`ALTER TABLE orders ALTER COLUMN cep TYPE TEXT`);
      } catch (e) {}

      // Preserva configurações editadas no painel /admin (DO NOTHING em vez de sobrescrever!)
      for (const [key, value] of Object.entries(defaultSettings)) {
        await pgQuery(
          'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
          [key, value]
        );
      }

      pgInitialized = true;
      lastDbError = null;
      console.log('✅ [Servidor] Tabelas PostgreSQL (Neon/Nuvem) inicializadas com sucesso.');
    })().catch((err) => {
      pgInitPromise = null;
      lastDbError = err.message;
      console.error('❌ [Servidor] Erro ao inicializar PostgreSQL:', err.message);
      throw err;
    });
  }
  return pgInitPromise;
}

// Inicialização das tabelas no servidor
async function initDb() {
  if (isPostgres) {
    try {
      await ensurePgReady();
    } catch (err) {
      // Será tentado novamente automaticamente na próxima requisição
    }
  } else if (isSqlite) {
    try {
      sqliteDb.exec(`
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS orders (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tracking_code TEXT UNIQUE NOT NULL,
          customer_name TEXT NOT NULL,
          customer_phone TEXT NOT NULL,
          address TEXT NOT NULL,
          number TEXT,
          complement TEXT,
          neighborhood TEXT,
          city TEXT NOT NULL,
          state TEXT NOT NULL,
          cep TEXT NOT NULL,
          items_description TEXT,
          status TEXT NOT NULL DEFAULT 'Objeto postado',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS tracking_checkpoints (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          order_id INTEGER NOT NULL,
          status TEXT NOT NULL,
          description TEXT NOT NULL,
          location TEXT NOT NULL,
          timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY(order_id) REFERENCES orders(id) ON DELETE CASCADE
        );
      `);

      const setStmt = sqliteDb.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
      for (const [key, value] of Object.entries(defaultSettings)) {
        setStmt.run(key, value);
      }
      console.log('✅ [Servidor] Tabelas SQLite inicializadas.');
    } catch (err) {
      lastDbError = err.message;
      console.error('❌ [Servidor] Erro ao inicializar SQLite:', err);
    }
  }
}

initDb();

const dbHelpers = {
  getDatabaseInfo() {
    return {
      type: isPostgres ? 'PostgreSQL (Neon / Nuvem)' : (isSqlite ? 'SQLite (Arquivo Local)' : 'JSON (Arquivo data/orders.json)'),
      isCloud: isPostgres,
      ready: isPostgres ? pgInitialized : true,
      lastError: lastDbError
    };
  },

  async getSetting(key) {
    if (isPostgres) {
      await ensurePgReady();
      const res = await pgQuery('SELECT value FROM settings WHERE key = $1', [key]);
      return res.rows[0] ? res.rows[0].value : defaultSettings[key] || null;
    } else if (isSqlite) {
      const row = sqliteDb.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      return row ? row.value : defaultSettings[key] || null;
    } else {
      const data = readJsonDb();
      return (data.settings && data.settings[key]) || defaultSettings[key] || null;
    }
  },

  async getAllSettings() {
    const config = { ...defaultSettings };
    if (isPostgres) {
      await ensurePgReady();
      const res = await pgQuery('SELECT key, value FROM settings');
      res.rows.forEach(r => { config[r.key] = r.value; });
    } else if (isSqlite) {
      const rows = sqliteDb.prepare('SELECT key, value FROM settings').all();
      rows.forEach(r => { config[r.key] = r.value; });
    } else {
      const data = readJsonDb();
      return { ...defaultSettings, ...(data.settings || {}) };
    }
    return config;
  },

  async setSetting(key, value) {
    if (isPostgres) {
      await ensurePgReady();
      await pgQuery(
        'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
        [key, String(value)]
      );
    } else if (isSqlite) {
      sqliteDb.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, String(value));
    } else {
      const data = readJsonDb();
      if (!data.settings) data.settings = {};
      data.settings[key] = String(value);
      writeJsonDb(data);
    }
    return true;
  },

  async generateTrackingCode() {
    if (isPostgres) await ensurePgReady();
    let code;
    let exists = true;
    while (exists) {
      const num = Math.floor(100000000 + Math.random() * 900000000);
      code = `FL${num}BR`;
      if (isPostgres) {
        const res = await pgQuery('SELECT id FROM orders WHERE tracking_code = $1', [code]);
        exists = res.rows.length > 0;
      } else if (isSqlite) {
        const row = sqliteDb.prepare('SELECT id FROM orders WHERE tracking_code = ?').get(code);
        exists = !!row;
      } else {
        const data = readJsonDb();
        exists = (data.orders || []).some(o => o.tracking_code === code);
      }
    }
    return code;
  },

  async getAllOrders() {
    if (isPostgres) {
      await ensurePgReady();
      const res = await pgQuery(`
        SELECT o.*,
          (SELECT COUNT(*) FROM tracking_checkpoints WHERE order_id = o.id)::int as checkpoint_count,
          (SELECT MAX(timestamp) FROM tracking_checkpoints WHERE order_id = o.id) as last_update
        FROM orders o
        ORDER BY o.id DESC
      `);
      return res.rows;
    } else if (isSqlite) {
      return sqliteDb.prepare(`
        SELECT o.*,
          (SELECT COUNT(*) FROM tracking_checkpoints WHERE order_id = o.id) as checkpoint_count,
          (SELECT MAX(timestamp) FROM tracking_checkpoints WHERE order_id = o.id) as last_update
        FROM orders o
        ORDER BY o.id DESC
      `).all();
    } else {
      const data = readJsonDb();
      return (data.orders || []).slice().reverse().map(o => {
        const cps = (data.checkpoints || []).filter(c => c.order_id === o.id);
        return {
          ...o,
          checkpoint_count: cps.length,
          last_update: cps.length ? cps[cps.length - 1].timestamp : o.updated_at
        };
      });
    }
  },

  async getOrderById(id) {
    if (isPostgres) {
      await ensurePgReady();
      const orderRes = await pgQuery('SELECT * FROM orders WHERE id = $1', [id]);
      if (orderRes.rows.length === 0) return null;
      const order = orderRes.rows[0];
      const cpRes = await pgQuery('SELECT * FROM tracking_checkpoints WHERE order_id = $1 ORDER BY id ASC', [id]);
      order.checkpoints = cpRes.rows;
      return order;
    } else if (isSqlite) {
      const order = sqliteDb.prepare('SELECT * FROM orders WHERE id = ?').get(id);
      if (!order) return null;
      order.checkpoints = sqliteDb.prepare('SELECT * FROM tracking_checkpoints WHERE order_id = ? ORDER BY id ASC').all(id);
      return order;
    } else {
      const data = readJsonDb();
      const order = (data.orders || []).find(o => o.id == id);
      if (!order) return null;
      order.checkpoints = (data.checkpoints || []).filter(c => c.order_id == id);
      return order;
    }
  },

  async getOrderByTrackingCode(code) {
    const cleanCode = (code || '').trim().toUpperCase();
    if (isPostgres) {
      await ensurePgReady();
      const orderRes = await pgQuery('SELECT * FROM orders WHERE UPPER(tracking_code) = $1', [cleanCode]);
      if (orderRes.rows.length === 0) return null;
      const order = orderRes.rows[0];
      const cpRes = await pgQuery('SELECT * FROM tracking_checkpoints WHERE order_id = $1 ORDER BY id ASC', [order.id]);
      order.checkpoints = cpRes.rows;
      return order;
    } else if (isSqlite) {
      const order = sqliteDb.prepare('SELECT * FROM orders WHERE UPPER(tracking_code) = ?').get(cleanCode);
      if (!order) return null;
      order.checkpoints = sqliteDb.prepare('SELECT * FROM tracking_checkpoints WHERE order_id = ? ORDER BY id ASC').all(order.id);
      return order;
    } else {
      const data = readJsonDb();
      const order = (data.orders || []).find(o => (o.tracking_code || '').toUpperCase() === cleanCode);
      if (!order) return null;
      order.checkpoints = (data.checkpoints || []).filter(c => c.order_id == order.id);
      return order;
    }
  },

  async createOrder(orderData) {
    if (isPostgres) await ensurePgReady();

    const now = getBrasiliaTimestamp();
    const rawCode = String(orderData.tracking_code || '').trim().toUpperCase();
    const tracking_code = rawCode || await this.generateTrackingCode();
    const initialStatus = 'Objeto postado';

    const cleanCustomerName = String(orderData.customer_name || '').trim();
    const cleanCustomerPhone = String(orderData.customer_phone || '').trim();
    const cleanAddress = String(orderData.address || '').trim();
    const cleanNumber = String(orderData.number || '').trim();
    const cleanComplement = String(orderData.complement || '').trim();
    const cleanNeighborhood = String(orderData.neighborhood || '').trim();
    const cleanCity = String(orderData.city || 'Presidente Prudente').trim();
    const cleanState = String(orderData.state || 'SP').trim().toUpperCase();
    const cleanCep = String(orderData.cep || '').trim();
    const cleanItems = String(orderData.items_description || 'iPhone Original Lacrado').trim();

    let orderId = null;

    if (isPostgres) {
      const res = await pgQuery(`
        INSERT INTO orders (
          tracking_code, customer_name, customer_phone, address, number, complement,
          neighborhood, city, state, cep, items_description, status, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        RETURNING id
      `, [
        tracking_code, cleanCustomerName, cleanCustomerPhone,
        cleanAddress, cleanNumber, cleanComplement,
        cleanNeighborhood, cleanCity, cleanState,
        cleanCep, cleanItems, initialStatus, now, now
      ]);
      orderId = res.rows[0].id;
    } else if (isSqlite) {
      const stmt = sqliteDb.prepare(`
        INSERT INTO orders (
          tracking_code, customer_name, customer_phone, address, number, complement,
          neighborhood, city, state, cep, items_description, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const res = stmt.run(
        tracking_code, cleanCustomerName, cleanCustomerPhone,
        cleanAddress, cleanNumber, cleanComplement,
        cleanNeighborhood, cleanCity, cleanState,
        cleanCep, cleanItems, initialStatus, now, now
      );
      orderId = res.lastInsertRowid;
    } else {
      const data = readJsonDb();
      if (data.orders.some(o => (o.tracking_code || '').toUpperCase() === tracking_code)) {
        const dupErr = new Error('UNIQUE constraint failed: orders.tracking_code');
        dupErr.code = '23505';
        throw dupErr;
      }
      orderId = data.orders.length ? Math.max(...data.orders.map(o => Number(o.id) || 0)) + 1 : 1;
      const newOrder = {
        id: orderId,
        tracking_code,
        customer_name: cleanCustomerName,
        customer_phone: cleanCustomerPhone,
        address: cleanAddress,
        number: cleanNumber,
        complement: cleanComplement,
        neighborhood: cleanNeighborhood,
        city: cleanCity,
        state: cleanState,
        cep: cleanCep,
        items_description: cleanItems,
        status: initialStatus,
        created_at: now,
        updated_at: now
      };
      data.orders.push(newOrder);
      writeJsonDb(data);
    }

    // Cria primeiro checkpoint de postagem automaticamente
    await this.addCheckpoint(
      orderId,
      'Objeto postado',
      'Mercadoria lacrada recebida na agência de envios expressos.',
      'Pres. Prudente / SP',
      now
    );

    return await this.getOrderById(orderId);
  },

  async addCheckpoint(orderId, status, description, location, timestamp = null) {
    const time = timestamp || getBrasiliaTimestamp();

    if (isPostgres) {
      await ensurePgReady();
      await pgQuery(`
        INSERT INTO tracking_checkpoints (order_id, status, description, location, timestamp)
        VALUES ($1, $2, $3, $4, $5)
      `, [orderId, status, description, location, time]);

      await pgQuery(`
        UPDATE orders SET status = $1, updated_at = $2 WHERE id = $3
      `, [status, time, orderId]);
    } else if (isSqlite) {
      sqliteDb.prepare(`
        INSERT INTO tracking_checkpoints (order_id, status, description, location, timestamp)
        VALUES (?, ?, ?, ?, ?)
      `).run(orderId, status, description, location, time);

      sqliteDb.prepare(`
        UPDATE orders SET status = ?, updated_at = ? WHERE id = ?
      `).run(status, time, orderId);
    } else {
      const data = readJsonDb();
      const cpId = data.checkpoints.length ? Math.max(...data.checkpoints.map(c => Number(c.id) || 0)) + 1 : 1;
      data.checkpoints.push({
        id: cpId,
        order_id: Number(orderId),
        status,
        description,
        location,
        timestamp: time
      });
      const order = data.orders.find(o => o.id == orderId);
      if (order) {
        order.status = status;
        order.updated_at = time;
      }
      writeJsonDb(data);
    }
    return true;
  },

  async deleteOrder(id) {
    if (isPostgres) {
      await ensurePgReady();
      await pgQuery('DELETE FROM orders WHERE id = $1', [id]);
    } else if (isSqlite) {
      sqliteDb.prepare('DELETE FROM tracking_checkpoints WHERE order_id = ?').run(id);
      sqliteDb.prepare('DELETE FROM orders WHERE id = ?').run(id);
    } else {
      const data = readJsonDb();
      data.orders = data.orders.filter(o => o.id != id);
      data.checkpoints = data.checkpoints.filter(c => c.order_id != id);
      writeJsonDb(data);
    }
    return true;
  }
};

module.exports = {
  dbHelpers,
  getBrasiliaTimestamp
};

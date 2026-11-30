import fs from 'node:fs';
import path from 'node:path';

function encodeTursoArg(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return { type: 'integer', value: String(v) };
    return { type: 'float', value: v };
  }
  if (typeof v === 'boolean') return { type: 'integer', value: v ? '1' : '0' };
  return { type: 'text', value: String(v) };
}

function decodeTursoCell(cell) {
  if (!cell || cell.type === 'null') return null;
  if (cell.type === 'integer' || cell.type === 'float') return Number(cell.value);
  return cell.value;
}

function createTursoAdapter(databaseUrl, authToken) {
  const httpUrl = databaseUrl.replace(/^libsql:\/\//i, 'https://').replace(/\/+$/, '');
  const endpoint = `${httpUrl}/v2/pipeline`;

  async function pipeline(statements) {
    const requests = statements.map(({ sql, params = [] }) => ({
      type: 'execute',
      stmt: { sql, args: params.map(encodeTursoArg) },
    }));
    requests.push({ type: 'close' });

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ requests }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Turso HTTP ${res.status}: ${errText}`);
    }

    const data = await res.json();
    const out = [];
    for (const item of data.results || []) {
      if (item.type === 'error') {
        throw new Error(`Turso SQL error: ${item.error?.message || JSON.stringify(item.error)}`);
      }
      if (item.type === 'ok' && item.response?.type === 'execute') {
        const result = item.response.result;
        const cols = (result.cols || []).map((c) => c.name);
        const rows = (result.rows || []).map((r) => {
          const obj = {};
          cols.forEach((col, i) => {
            obj[col] = decodeTursoCell(r[i]);
          });
          return obj;
        });
        out.push({
          rows,
          lastInsertRowid: result.last_insert_rowid ? Number(result.last_insert_rowid) : null,
        });
      }
    }
    return out;
  }

  return {
    isTurso: true,
    async get(sql, ...params) {
      const [res] = await pipeline([{ sql, params }]);
      return res?.rows?.[0];
    },
    async all(sql, ...params) {
      const [res] = await pipeline([{ sql, params }]);
      return res?.rows || [];
    },
    async run(sql, ...params) {
      const [res] = await pipeline([{ sql, params }]);
      return { lastInsertRowid: res?.lastInsertRowid };
    },
    async exec(multiSql) {
      const statements = multiSql
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((sql) => ({ sql, params: [] }));
      if (statements.length > 0) {
        await pipeline(statements);
      }
    },
  };
}

async function createLocalSqliteAdapter(dbPath) {
  const modName = 'node:sqlite';
  const { DatabaseSync } = await import(modName);
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL;');
  raw.exec('PRAGMA foreign_keys = ON;');

  return {
    isTurso: false,
    async get(sql, ...params) {
      return raw.prepare(sql).get(...params);
    },
    async all(sql, ...params) {
      return raw.prepare(sql).all(...params);
    },
    async run(sql, ...params) {
      const info = raw.prepare(sql).run(...params);
      return { lastInsertRowid: Number(info.lastInsertRowid) };
    },
    async exec(sql) {
      raw.exec(sql);
    },
  };
}

async function ensureColumn(db, table, column, definition) {
  const cols = (await db.all(`PRAGMA table_info(${table})`)).map((c) => c.name);
  if (!cols.includes(column)) {
    await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Initializes either Turso (when TURSO_DATABASE_URL + TURSO_AUTH_TOKEN are set)
 * or local SQLite (for local dev and tests), runs migrations, and seeds templates.
 */
export async function initDatabase(dbPath = process.env.DB_PATH || './data/bot.sqlite') {
  const tursoUrl = process.env.TURSO_DATABASE_URL;
  const tursoToken = process.env.TURSO_AUTH_TOKEN;

  const db =
    tursoUrl && tursoToken && dbPath !== ':memory:'
      ? createTursoAdapter(tursoUrl, tursoToken)
      : await createLocalSqliteAdapter(dbPath);

  await db.exec(`
    CREATE TABLE IF NOT EXISTS businesses (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('booking', 'ordering')),
      category TEXT NOT NULL CHECK(category IN ('salon', 'clinic', 'shop')),
      currency TEXT NOT NULL DEFAULT 'EGP ',
      welcome_message TEXT NOT NULL,
      phone_number_id TEXT DEFAULT '',
      whatsapp_access_token TEXT NOT NULL DEFAULT '',
      verify_token TEXT NOT NULL DEFAULT 'sono-verify-2026',
      open_hour INTEGER NOT NULL DEFAULT 9,
      close_hour INTEGER NOT NULL DEFAULT 22,
      slot_interval_min INTEGER NOT NULL DEFAULT 30,
      working_days TEXT NOT NULL DEFAULT '[0,1,2,3,4,5,6]',
      delivery_fee REAL NOT NULL DEFAULT 0,
      instapay_handle TEXT NOT NULL DEFAULT '',
      fawry_merchant_code TEXT NOT NULL DEFAULT '',
      payment_methods TEXT NOT NULL DEFAULT '["instapay","fawry","cod"]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS catalog_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      aliases TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      price REAL NOT NULL DEFAULT 0,
      cost_price REAL NOT NULL DEFAULT 0,
      duration_min INTEGER NOT NULL DEFAULT 30,
      modifiers_json TEXT NOT NULL DEFAULT '[]',
      photo TEXT NOT NULL DEFAULT '',
      sold_out INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      customer_phone TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      service_id INTEGER NOT NULL,
      service_name TEXT NOT NULL,
      price REAL NOT NULL DEFAULT 0,
      cost_price REAL NOT NULL DEFAULT 0,
      date TEXT NOT NULL,
      time_slot TEXT NOT NULL,
      duration_min INTEGER NOT NULL DEFAULT 30,
      status TEXT NOT NULL DEFAULT 'confirmed' CHECK(status IN ('confirmed', 'completed', 'cancelled')),
      payment_method TEXT NOT NULL DEFAULT 'cod',
      payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment_status IN ('unpaid', 'awaiting_verification', 'paid', 'failed')),
      payment_reference TEXT NOT NULL DEFAULT '',
      paid_at TEXT DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      customer_phone TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      items_json TEXT NOT NULL,
      fulfillment TEXT NOT NULL CHECK(fulfillment IN ('pickup', 'delivery')),
      address TEXT NOT NULL DEFAULT '',
      subtotal REAL NOT NULL DEFAULT 0,
      delivery_fee REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      total_cost REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'preparing', 'ready', 'completed', 'cancelled')),
      payment_method TEXT NOT NULL DEFAULT 'cod',
      payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK(payment_status IN ('unpaid', 'awaiting_verification', 'paid', 'failed')),
      payment_reference TEXT NOT NULL DEFAULT '',
      paid_at TEXT DEFAULT '',
      source TEXT NOT NULL DEFAULT 'text',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      customer_phone TEXT NOT NULL,
      customer_name TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'idle',
      draft_json TEXT NOT NULL DEFAULT '{}',
      handoff_reason TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (business_id, customer_phone)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      customer_phone TEXT NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
      msg_type TEXT NOT NULL DEFAULT 'text',
      body TEXT NOT NULL,
      buttons_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
  `);

  await ensureColumn(db, 'businesses', 'instapay_handle', "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, 'businesses', 'fawry_merchant_code', "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, 'businesses', 'payment_methods', "TEXT NOT NULL DEFAULT '[\"instapay\",\"fawry\",\"cod\"]'");
  await ensureColumn(db, 'businesses', 'whatsapp_access_token', "TEXT NOT NULL DEFAULT ''");

  await ensureColumn(db, 'catalog_items', 'aliases', "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, 'catalog_items', 'cost_price', 'REAL NOT NULL DEFAULT 0');
  await ensureColumn(db, 'catalog_items', 'modifiers_json', "TEXT NOT NULL DEFAULT '[]'");
  await ensureColumn(db, 'catalog_items', 'photo', "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, 'catalog_items', 'sold_out', 'INTEGER NOT NULL DEFAULT 0');

  await ensureColumn(db, 'bookings', 'cost_price', 'REAL NOT NULL DEFAULT 0');
  await ensureColumn(db, 'bookings', 'payment_method', "TEXT NOT NULL DEFAULT 'cod'");
  await ensureColumn(db, 'bookings', 'payment_status', "TEXT NOT NULL DEFAULT 'unpaid'");
  await ensureColumn(db, 'bookings', 'payment_reference', "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, 'bookings', 'paid_at', "TEXT DEFAULT ''");

  await ensureColumn(db, 'orders', 'total_cost', 'REAL NOT NULL DEFAULT 0');
  await ensureColumn(db, 'orders', 'payment_method', "TEXT NOT NULL DEFAULT 'cod'");
  await ensureColumn(db, 'orders', 'payment_status', "TEXT NOT NULL DEFAULT 'unpaid'");
  await ensureColumn(db, 'orders', 'payment_reference', "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, 'orders', 'paid_at', "TEXT DEFAULT ''");
  await ensureColumn(db, 'orders', 'source', "TEXT NOT NULL DEFAULT 'text'");

  await ensureColumn(db, 'sessions', 'handoff_reason', "TEXT NOT NULL DEFAULT ''");
  await ensureColumn(db, 'messages', 'msg_type', "TEXT NOT NULL DEFAULT 'text'");

  const countRow = await db.get('SELECT COUNT(*) AS cnt FROM businesses');
  if (countRow.cnt === 0) {
    await seedTemplates(db);
  }

  return db;
}

async function seedTemplates(db) {
  const now = new Date();
  const nowIso = now.toISOString();
  const daysAgo = (d) => new Date(now.getTime() - d * 86400000).toISOString();

  const bizSql = `
    INSERT INTO businesses (
      id, name, type, category, currency, welcome_message,
      phone_number_id, verify_token, open_hour, close_hour,
      slot_interval_min, working_days, delivery_fee,
      instapay_handle, fawry_merchant_code, payment_methods, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;

  const itemSql = `
    INSERT INTO catalog_items (
      business_id, name, aliases, description, price, cost_price,
      duration_min, modifiers_json, sold_out, active, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)
  `;

  await db.run(
    bizSql,
    'cairo-brew',
    'Cairo Brew & Bites',
    'ordering',
    'shop',
    'EGP ',
    'أهلاً بيك في Cairo Brew & Bites! ابعت رقم الصنف أو ابعتلنا فويس نوت بطلبك.',
    'demo-cairo-brew',
    'sono-verify-2026',
    8,
    23,
    30,
    '[0,1,2,3,4,5,6]',
    25,
    'cairobrew@instapay',
    '78412',
    '["instapay","fawry","cod"]',
    nowIso
  );

  const icedLatte = (
    await db.run(
      itemSql,
      'cairo-brew',
      'Iced Spanish Latte',
      'سبانش لاتيه,ايس لاتيه,لاتيه ساقع,spanish latte,iced latte',
      'Double shot espresso with condensed milk',
      95,
      24,
      0,
      '["Oat Milk (+20)", "Extra Shot (+25)", "Less Ice"]',
      1
    )
  ).lastInsertRowid;

  const turkeySandwich = (
    await db.run(
      itemSql,
      'cairo-brew',
      'Smoked Turkey Croissant',
      'كرواسون تركي,ساندوتش تركي,تركي,turkey croissant,croissant',
      'Butter croissant with smoked turkey & cheddar',
      130,
      78,
      0,
      '["No Cheese", "Extra Turkey (+35)", "Heated"]',
      2
    )
  ).lastInsertRowid;

  const shawarmaWrap = (
    await db.run(
      itemSql,
      'cairo-brew',
      'Chicken Shawarma Wrap',
      'شاورما فراخ,شاورما,ساندوتش شاورما,shawarma',
      'Grilled marinated chicken, garlic sauce, pickles',
      115,
      52,
      0,
      '["Extra Toumeya", "No Pickles", "Spicy"]',
      3
    )
  ).lastInsertRowid;

  const matcha = (
    await db.run(
      itemSql,
      'cairo-brew',
      'Iced Matcha Latte',
      'ماتشا,ايس ماتشا,matcha',
      'Ceremonial grade matcha with cold milk',
      120,
      28,
      0,
      '["Almond Milk (+20)", "Honey"]',
      4
    )
  ).lastInsertRowid;

  const orderSql = `
    INSERT INTO orders (
      id, business_id, customer_phone, customer_name, items_json,
      fulfillment, address, subtotal, delivery_fee, total, total_cost,
      status, payment_method, payment_status, payment_reference, paid_at, source, notes, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;

  await db.run(
    orderSql,
    'OR-4101',
    'cairo-brew',
    '+201001112233',
    'Nourhan Adel',
    JSON.stringify([
      { item_id: Number(icedLatte), name: 'Iced Spanish Latte', price: 95, cost_price: 24, qty: 2 },
      { item_id: Number(matcha), name: 'Iced Matcha Latte', price: 120, cost_price: 28, qty: 1 },
    ]),
    'delivery',
    'Maadi, Street 9, Bldg 14',
    310,
    25,
    335,
    76,
    'completed',
    'instapay',
    'paid',
    'IPN-99281',
    daysAgo(19),
    'voice',
    'Voice note order',
    daysAgo(19)
  );

  await db.run(
    orderSql,
    'OR-4102',
    'cairo-brew',
    '+201095554433',
    'Karim Hassan',
    JSON.stringify([
      { item_id: Number(turkeySandwich), name: 'Smoked Turkey Croissant', price: 130, cost_price: 78, qty: 3 },
    ]),
    'pickup',
    '',
    390,
    0,
    390,
    234,
    'completed',
    'fawry',
    'paid',
    '94810293',
    daysAgo(16),
    'text',
    '',
    daysAgo(16)
  );

  await db.run(
    orderSql,
    'OR-4103',
    'cairo-brew',
    '+201122334455',
    'Salma Tarek',
    JSON.stringify([
      { item_id: Number(shawarmaWrap), name: 'Chicken Shawarma Wrap', price: 115, cost_price: 52, qty: 2 },
      { item_id: Number(icedLatte), name: 'Iced Spanish Latte', price: 95, cost_price: 24, qty: 2 },
    ]),
    'delivery',
    'Zamalek, 26th of July Corridor',
    420,
    25,
    445,
    152,
    'preparing',
    'instapay',
    'awaiting_verification',
    'IPN-PENDING',
    '',
    'voice',
    '2 shawarma extra toumeya + 2 spanish latte',
    daysAgo(0)
  );

  await db.run(
    bizSql,
    'glow-salon',
    'Glow & Co. Salon',
    'booking',
    'salon',
    'EGP ',
    'Welcome to Glow & Co. Salon! Book your next appointment right here in seconds.',
    'demo-salon-phone-id',
    'sono-verify-2026',
    10,
    21,
    30,
    '[1,2,3,4,5,6]',
    0,
    'glowsalon@instapay',
    '78455',
    '["instapay","fawry","cod"]',
    nowIso
  );
  await db.run(itemSql, 'glow-salon', 'Haircut & Blow-dry', 'قص شعر,سشوار,haircut', 'Wash, cut & styling', 450, 80, 45, '[]', 1);
  await db.run(itemSql, 'glow-salon', 'Gel Manicure', 'مانيكير,جل,manicure', 'Classic or French gel finish', 350, 70, 30, '[]', 2);
  await db.run(itemSql, 'glow-salon', 'Keratin Treatment', 'كيراتين,keratin', 'Smoothing hair treatment', 1800, 650, 90, '[]', 3);

  await db.run(
    bizSql,
    'city-dental',
    'City Care Dental Clinic',
    'booking',
    'clinic',
    'EGP ',
    'Hello! Welcome to City Care Dental Clinic. Let us help you schedule your visit.',
    'demo-clinic-phone-id',
    'sono-verify-2026',
    9,
    18,
    30,
    '[0,1,2,3,4,6]',
    0,
    'citydental@instapay',
    '78490',
    '["instapay","cod"]',
    nowIso
  );
  await db.run(itemSql, 'city-dental', 'Checkup & Cleaning', 'كشف,تنظيف اسنان,checkup', 'Oral exam & scaling', 600, 120, 45, '[]', 1);
  await db.run(itemSql, 'city-dental', 'Teeth Whitening', 'تبييض اسنان,whitening', 'In-clinic 1-hour brightening', 2500, 700, 60, '[]', 2);
}

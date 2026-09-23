/**
 * Railway Postgres store — single source of truth when DATABASE_URL is set.
 * No Supabase. Local JSON is used only if DATABASE_URL is missing (laptop dev).
 */
const { Pool } = require('pg');

const url = String(process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim();
const configured = Boolean(url) && !url.includes('YOUR_PASSWORD') && !url.includes('[YOUR-PASSWORD]');

let pool = null;
if (configured) {
  pool = new Pool({
    connectionString: url,
    ssl: url.includes('localhost') || url.includes('127.0.0.1') ? false : { rejectUnauthorized: false },
    max: 5,
  });
}

async function query(text, params) {
  if (!pool) throw new Error('Postgres is not configured (set DATABASE_URL)');
  return pool.query(text, params);
}

async function ensureSchema() {
  if (!pool) return { skipped: true };
  await query(`
    CREATE TABLE IF NOT EXISTS bank_users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      email TEXT,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS bank_users_email_idx ON bank_users ((lower(email)));
    CREATE TABLE IF NOT EXISTS bank_kv (
      key TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  return { ok: true };
}

function asUserMap(rows) {
  const users = {};
  for (const row of rows) {
    const u = row.payload;
    if (!u || !u.username) continue;
    users[String(u.username).toLowerCase()] = u;
  }
  return users;
}

async function loadAllUsers() {
  if (!pool) return null;
  const { rows } = await query('SELECT payload FROM bank_users');
  return { users: asUserMap(rows) };
}

async function saveAllUsers(data) {
  if (!pool || !data || !data.users) return { skipped: true };
  const users = Object.values(data.users);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const u of users) {
      if (!u || !u.id || !u.username) continue;
      await client.query(
        `INSERT INTO bank_users (id, username, email, payload, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET
           username = EXCLUDED.username,
           email = EXCLUDED.email,
           payload = EXCLUDED.payload,
           updated_at = now()`,
        [u.id, String(u.username).toLowerCase(), u.email || null, JSON.stringify(u)]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
  return { ok: true, count: users.length };
}

async function loadKv(key, fallback) {
  if (!pool) return fallback;
  const { rows } = await query('SELECT payload FROM bank_kv WHERE key = $1', [key]);
  if (!rows[0]) return fallback;
  return rows[0].payload;
}

async function saveKv(key, payload) {
  if (!pool) return { skipped: true };
  await query(
    `INSERT INTO bank_kv (key, payload, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()`,
    [key, JSON.stringify(payload)]
  );
  return { ok: true };
}

async function ping() {
  if (!pool) return { ok: false, configured: false, provider: 'none' };
  try {
    await query('SELECT 1');
    return { ok: true, configured: true, provider: 'railway-postgres' };
  } catch (err) {
    return { ok: false, configured: true, provider: 'railway-postgres', error: err.message };
  }
}

module.exports = {
  configured,
  ensureSchema,
  loadAllUsers,
  saveAllUsers,
  loadKv,
  saveKv,
  ping,
};

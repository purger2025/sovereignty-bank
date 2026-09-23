/**
 * Supabase persistence layer for Sovereignty Bank.
 * - Local JSON remains always-on fallback.
 * - With SUPABASE_SERVICE_ROLE_KEY: dual-write users/sessions via RPC.
 * Never log secrets.
 */
const { createClient } = require('@supabase/supabase-js');

const url = (process.env.SUPABASE_URL || '').trim();
const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const anonKey = (process.env.SUPABASE_ANON_KEY || '').trim();
const key = serviceKey || anonKey;
const hasServiceRole = Boolean(serviceKey);

let client = null;
if (url && key) {
  try {
    client = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  } catch (err) {
    console.warn('[supabase] client init failed:', err.message);
  }
}

function toAppUser(row) {
  if (!row) return null;
  if (row.fullName || row.passwordHash) return row; // already app-shaped from RPC
  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone || '',
    salt: row.salt,
    passwordHash: row.password_hash,
    accountStatus: row.account_status,
    kycStatus: row.kyc_status,
    kycVerified: Boolean(row.kyc_verified),
    kycVerifiedAt: row.kyc_verified_at,
    kyc: row.kyc || null,
    address: row.address || null,
    checking: Number(row.checking || 0),
    savings: Number(row.savings || 0),
    ledger: Array.isArray(row.ledger) ? row.ledger : row.ledger || [],
    virtualAccount: row.virtual_account || null,
    stripeCustomerId: row.stripe_customer_id || null,
    unitCustomerId: row.unit_customer_id || null,
    unitApplicationId: row.unit_application_id || null,
    knownDevices: row.known_devices || [],
    preValidated: Boolean(row.pre_validated),
    preValidation: row.pre_validation || null,
    isTestAccount: Boolean(row.is_test_account),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function userPayload(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    fullName: user.fullName,
    email: user.email,
    phone: user.phone || '',
    salt: user.salt,
    passwordHash: user.passwordHash,
    accountStatus: user.accountStatus,
    kycStatus: user.kycStatus,
    kycVerified: Boolean(user.kycVerified),
    kycVerifiedAt: user.kycVerifiedAt || null,
    kyc: user.kyc || {},
    address: user.address || null,
    checking: Number(user.checking || 0),
    savings: Number(user.savings || 0),
    ledger: user.ledger || [],
    virtualAccount: user.virtualAccount || null,
    stripeCustomerId: user.stripeCustomerId || null,
    unitCustomerId: user.unitCustomerId || null,
    unitApplicationId: user.unitApplicationId || null,
    knownDevices: user.knownDevices || [],
    preValidated: Boolean(user.preValidated),
    preValidation: user.preValidation || null,
    isTestAccount: Boolean(user.isTestAccount),
    createdAt: user.createdAt || new Date().toISOString(),
  };
}

async function rpc(name, args) {
  if (!client || !hasServiceRole) {
    return { data: null, error: { message: 'service role not configured' } };
  }
  return client.rpc(name, args);
}

async function mirrorUserToSupabase(user) {
  if (!client) return { skipped: true, reason: 'supabase not configured' };
  const payload = userPayload(user);
  if (!payload) return { skipped: true };

  if (hasServiceRole) {
    const { data, error } = await rpc('bank_upsert_user', { payload });
    if (error) return { ok: false, error: error.message };
    return { ok: true, data };
  }

  // Anon key: public profile only (no password) — requires open RLS (not recommended).
  // Soft-fail so local signup still works.
  const { error } = await client.from('bank_users').upsert(
    {
      id: payload.id,
      username: payload.username,
      full_name: payload.fullName,
      email: payload.email,
      phone: payload.phone,
      account_status: payload.accountStatus,
      kyc_status: payload.kycStatus,
      kyc_verified: payload.kycVerified,
      checking: payload.checking,
      savings: payload.savings,
      is_test_account: payload.isTestAccount,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'id' }
  );
  if (error) return { ok: false, error: error.message, limited: true };
  return { ok: true, limited: true };
}

async function fetchUserByUsername(username) {
  if (!hasServiceRole || !client) return null;
  const { data, error } = await rpc('bank_get_user_by_username', {
    p_username: String(username || ''),
  });
  if (error || !data) return null;
  return toAppUser(data);
}

async function fetchUserById(userId) {
  if (!hasServiceRole || !client) return null;
  const { data, error } = await rpc('bank_get_user_by_id', { p_id: String(userId || '') });
  if (error || !data) return null;
  return toAppUser(data);
}

async function fetchUserByEmail(email) {
  if (!hasServiceRole || !client) return null;
  const { data, error } = await rpc('bank_get_user_by_email', {
    p_email: String(email || ''),
  });
  if (error || !data) return null;
  return toAppUser(data);
}

async function listUsersFromSupabase() {
  if (!hasServiceRole || !client) return null;
  const { data, error } = await rpc('bank_list_users');
  if (error || !data) return null;
  return (Array.isArray(data) ? data : []).map(toAppUser).filter(Boolean);
}

async function createSessionRemote(token, userId, deviceId, expiresAtMs) {
  if (!hasServiceRole || !client) return { skipped: true };
  const { error } = await rpc('bank_create_session', {
    p_token: token,
    p_user_id: userId,
    p_device_id: deviceId || null,
    p_expires_at: new Date(expiresAtMs).toISOString(),
  });
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

async function getSessionRemote(token) {
  if (!hasServiceRole || !client) return null;
  const { data, error } = await rpc('bank_get_session', { p_token: token });
  if (error || !data) return null;
  return data;
}

async function deleteSessionRemote(token) {
  if (!hasServiceRole || !client) return { skipped: true };
  const { error } = await rpc('bank_delete_session', { p_token: token });
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

async function pingSupabase() {
  if (!client) return { ok: false, configured: false, serviceRole: false };
  try {
    if (hasServiceRole) {
      const { error } = await rpc('bank_list_users');
      if (error) {
        // fallback: table select
        const t = await client.from('bank_users').select('id').limit(1);
        if (t.error) return { ok: false, configured: true, serviceRole: true, error: t.error.message };
        return { ok: true, configured: true, serviceRole: true, note: 'table ok; run schema RPCs' };
      }
      return { ok: true, configured: true, serviceRole: true, rpc: true };
    }
    const { error } = await client.from('bank_users').select('id').limit(1);
    if (error) return { ok: false, configured: true, serviceRole: false, error: error.message };
    return { ok: true, configured: true, serviceRole: false };
  } catch (err) {
    return { ok: false, configured: true, serviceRole: hasServiceRole, error: err.message };
  }
}

async function syncAllUsers(usersMap) {
  if (!hasServiceRole || !client || !usersMap) return { skipped: true };
  const users = Object.values(usersMap);
  let ok = 0;
  let fail = 0;
  for (const u of users) {
    const r = await mirrorUserToSupabase(u);
    if (r.ok) ok += 1;
    else fail += 1;
  }
  return { ok, fail, total: users.length };
}

module.exports = {
  client,
  mirrorUserToSupabase,
  fetchUserByUsername,
  fetchUserById,
  fetchUserByEmail,
  listUsersFromSupabase,
  createSessionRemote,
  getSessionRemote,
  deleteSessionRemote,
  pingSupabase,
  syncAllUsers,
  isConfigured: Boolean(client),
  hasServiceRole,
};

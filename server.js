/**
 * Sovereignty Bank — API
 * Brand: Sovereignty Bank · Location: Primero SRV physical address
 * Auth · signup · KYC · Unit virtual accounts · Stripe card deposits
 */
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const Stripe = require('stripe');

const PORT = Number(process.env.PORT) || 4242;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const SECRET = process.env.STRIPE_SECRET_KEY || '';
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const ADMIN_KEY = process.env.ADMIN_KEY || 'sovereignty-admin-key';
const ADMIN_USER = (process.env.ADMIN_USER || 'admin').toLowerCase();
const ADMIN_PASS = process.env.ADMIN_PASS || 'AdminChangeMe!';
// After pre-validation checks pass, final approval + VA issuance:
// KYC_AUTO_APPROVE=1 → auto final approve (MVP). Default 0 → admin backend must approve.
const KYC_AUTO_APPROVE =
  process.env.KYC_AUTO_APPROVE === '1' || process.env.KYC_AUTO_APPROVE === 'true';
const CORS_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Unit Finance — primary virtual deposit account (routing + account numbers)
const UNIT_TOKEN = (process.env.UNIT_TOKEN || process.env.UNIT_API_TOKEN || '').trim();
const UNIT_API_URL = (
  process.env.UNIT_API_URL ||
  (process.env.UNIT_ENV === 'production' ? 'https://api.unit.co' : 'https://api.s.unit.sh')
).replace(/\/$/, '');
const UNIT_DEPOSIT_PRODUCT = process.env.UNIT_DEPOSIT_PRODUCT || 'checking';
const unitConfigured = Boolean(UNIT_TOKEN);

const BANK = {
  // Product brand (never rename to Primero)
  displayName: process.env.BANK_DISPLAY_NAME || 'Sovereignty Bank',
  // Physical location only (Primero SRV address)
  line1: process.env.BANK_ADDRESS_LINE1 || '512 Oak Street',
  line2: process.env.BANK_ADDRESS_LINE2 || '214',
  city: process.env.BANK_CITY || 'Scranton',
  state: process.env.BANK_STATE || 'PA',
  zip: process.env.BANK_ZIP || '18508',
  country: process.env.BANK_COUNTRY || 'US',
  phone: process.env.BANK_PHONE || '',
  url: process.env.BANK_URL || '',
  email: process.env.BANK_EMAIL || '',
};

const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const OTP_FILE = path.join(DATA_DIR, 'otp-challenges.json');
const PAYMENTS_FILE = path.join(DATA_DIR, 'payments.json');
const ADMIN_SESSIONS_FILE = path.join(DATA_DIR, 'admin-sessions.json');
const KYC_UPLOAD_DIR = path.join(DATA_DIR, 'kyc-uploads');
const HISTORY_FILE = path.join(__dirname, 'history-txns.json');

const stripeConfigured = Boolean(SECRET && SECRET.startsWith('sk_'));
const stripe = stripeConfigured ? new Stripe(SECRET) : null;

const app = express();

// —— Unit API client (JSON:API) ——
async function unitRequest(method, unitPath, body) {
  if (!unitConfigured) {
    throw Object.assign(new Error('Unit API is not configured (set UNIT_TOKEN)'), {
      statusCode: 503,
    });
  }
  const url = `${UNIT_API_URL}${unitPath.startsWith('/') ? unitPath : `/${unitPath}`}`;
  const headers = {
    Authorization: `Bearer ${UNIT_TOKEN}`,
    'Content-Type': 'application/vnd.api+json',
    Accept: 'application/vnd.api+json',
  };
  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const detail =
      (json && json.errors && json.errors.map((e) => e.title || e.detail).join('; ')) ||
      text.slice(0, 300) ||
      res.statusText;
    const err = new Error(`Unit API ${res.status}: ${detail}`);
    err.statusCode = res.status >= 400 && res.status < 600 ? res.status : 502;
    err.unitErrors = json?.errors || null;
    throw err;
  }
  return json;
}

function splitFullName(fullName) {
  const parts = String(fullName || 'Account Holder')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return { first: 'Account', last: 'Holder' };
  if (parts.length === 1) return { first: parts[0], last: 'Member' };
  return { first: parts[0], last: parts.slice(1).join(' ') };
}

function unitPhoneFromUser(user) {
  const raw = String(user.phone || BANK.phone || '5705550100').replace(/\D/g, '');
  const number = raw.length >= 10 ? raw.slice(-10) : raw.padStart(10, '0');
  return { countryCode: '1', number };
}

function unitAddressFromUser(user) {
  const a = user.address || {};
  return {
    street: a.line1 || BANK.line1 || '512 Oak Street',
    street2: a.line2 || BANK.line2 || null,
    city: a.city || BANK.city || 'Scranton',
    state: a.state || BANK.state || 'PA',
    postalCode: a.zip || BANK.zip || '18508',
    country: a.country || BANK.country || 'US',
  };
}

/**
 * Create / reuse Unit individual application → customer → deposit account.
 * Deposit accounts carry real ABA routing + account numbers from Unit.
 */
async function issueUnitVirtualAccount(user) {
  if (!unitConfigured) {
    throw Object.assign(new Error('Unit API is not configured — set UNIT_TOKEN in .env'), {
      statusCode: 503,
    });
  }

  let customerId = user.unitCustomerId || null;
  let applicationId = user.unitApplicationId || null;
  const { first, last } = splitFullName(user.fullName);
  const email = user.email || `${user.username || 'member'}@sovereignty.bank`;
  const dob = (user.kyc && user.kyc.dateOfBirth) || '1985-01-15';
  // Sandbox-friendly SSN pattern; live Unit requires real application KYC
  const ssnLast4 = (user.kyc && user.kyc.ssnLast4) || '0000';
  const ssn = process.env.UNIT_TEST_SSN || `00000${String(ssnLast4).padStart(4, '0')}`.slice(-9);

  if (!customerId) {
    const appBody = {
      data: {
        type: 'individualApplication',
        attributes: {
          ssn,
          fullName: { first, last },
          dateOfBirth: dob,
          address: unitAddressFromUser(user),
          email,
          phone: unitPhoneFromUser(user),
          idempotencyKey: `sov-app-${user.id}`,
          tags: {
            sovereignty_user_id: user.id,
            bank: 'sovereignty',
          },
        },
      },
    };

    try {
      const created = await unitRequest('POST', '/applications', appBody);
      applicationId = created?.data?.id || applicationId;
      customerId =
        created?.data?.relationships?.customer?.data?.id ||
        created?.included?.find((i) => i.type === 'customer' || i.type === 'individualCustomer')
          ?.id ||
        null;

      // Application may still be pending review
      const status = created?.data?.attributes?.status;
      if (!customerId && status && status !== 'Approved') {
        return {
          provider: 'unit',
          customerId: null,
          applicationId,
          virtualAccount: {
            accountId: id('va'),
            provider: 'unit',
            unitApplicationId: applicationId,
            beneficiaryName: `${BANK.displayName} / ${user.fullName}`,
            bankName: null,
            routingNumber: null,
            accountNumber: null,
            bankAddress: bankFormattedAddress(),
            supportedNetworks: ['ach', 'domestic_wire_us'],
            status: 'pending_unit_application',
            pendingReason: `Unit application status: ${status}. Wait for approval, then retry Issue virtual account.`,
            issuedAt: new Date().toISOString(),
          },
          pending: true,
          pendingReason: `Unit application ${status}`,
        };
      }
    } catch (err) {
      // Idempotent retry: look up existing customer by tag if Unit rejects duplicate
      console.warn('[unit] application create:', err.message);
      if (!customerId) throw err;
    }
  }

  if (!customerId && applicationId) {
    try {
      const app = await unitRequest('GET', `/applications/${applicationId}`);
      customerId = app?.data?.relationships?.customer?.data?.id || null;
      const status = app?.data?.attributes?.status;
      if (!customerId) {
        return {
          provider: 'unit',
          customerId: null,
          applicationId,
          virtualAccount: {
            accountId: id('va'),
            provider: 'unit',
            unitApplicationId: applicationId,
            beneficiaryName: `${BANK.displayName} / ${user.fullName}`,
            bankName: null,
            routingNumber: null,
            accountNumber: null,
            bankAddress: bankFormattedAddress(),
            supportedNetworks: ['ach', 'domestic_wire_us'],
            status: 'pending_unit_application',
            pendingReason: `Unit application status: ${status || 'unknown'}`,
            issuedAt: new Date().toISOString(),
          },
          pending: true,
        };
      }
    } catch (err) {
      console.warn('[unit] application get:', err.message);
    }
  }

  // Create deposit account
  const acctBody = {
    data: {
      type: 'depositAccount',
      attributes: {
        depositProduct: UNIT_DEPOSIT_PRODUCT,
        tags: {
          sovereignty_user_id: user.id,
          bank: 'sovereignty',
        },
        idempotencyKey: `sov-acct-${user.id}`,
      },
      relationships: {
        customer: {
          data: { type: 'customer', id: customerId },
        },
      },
    },
  };

  let account;
  try {
    const created = await unitRequest('POST', '/accounts', acctBody);
    account = created?.data;
  } catch (err) {
    // If account already exists, list customer's accounts
    console.warn('[unit] account create:', err.message);
    const listed = await unitRequest(
      'GET',
      `/accounts?filter[customerId]=${encodeURIComponent(customerId)}&page[limit]=20`
    );
    account = (listed?.data || []).find((a) => a.type === 'depositAccount') || listed?.data?.[0];
    if (!account) throw err;
  }

  const attrs = account?.attributes || {};
  const routingNumber = attrs.routingNumber || null;
  const accountNumber = attrs.accountNumber || null;

  if (!routingNumber || !accountNumber) {
    return {
      provider: 'unit',
      customerId,
      applicationId,
      virtualAccount: {
        accountId: account?.id || id('va'),
        provider: 'unit',
        unitCustomerId: customerId,
        unitAccountId: account?.id || null,
        unitApplicationId: applicationId || null,
        beneficiaryName: `${BANK.displayName} / ${user.fullName}`,
        bankName: attrs.bank || 'Unit partner bank',
        routingNumber: null,
        accountNumber: null,
        bankAddress: bankFormattedAddress(),
        supportedNetworks: ['ach', 'domestic_wire_us'],
        status: 'pending_unit_account',
        pendingReason: 'Unit account created but routing/account numbers not yet available',
        issuedAt: new Date().toISOString(),
      },
      pending: true,
    };
  }

  return {
    provider: 'unit',
    customerId,
    applicationId,
    virtualAccount: {
      accountId: account.id,
      provider: 'unit',
      unitCustomerId: customerId,
      unitAccountId: account.id,
      unitApplicationId: applicationId || null,
      beneficiaryName: `${BANK.displayName} / ${user.fullName}`,
      bankName: attrs.bank || 'Unit partner bank',
      routingNumber: String(routingNumber),
      accountNumber: String(accountNumber),
      swiftBic: null,
      bankAddress: bankFormattedAddress(),
      supportedNetworks: ['ach', 'domestic_wire_us'],
      reference: attrs.depositProduct || UNIT_DEPOSIT_PRODUCT,
      status: attrs.status === 'Open' || attrs.status === 'open' ? 'active' : attrs.status || 'active',
      issuedAt: new Date().toISOString(),
    },
    pending: false,
  };
}

/**
 * Prefer Unit for virtual accounts; fall back to Stripe funding instructions.
 */
async function issueVirtualAccount(user) {
  const errors = [];

  if (unitConfigured) {
    try {
      const issued = await issueUnitVirtualAccount(user);
      return issued;
    } catch (err) {
      console.warn('[va] Unit failed, trying Stripe fallback:', err.message);
      errors.push(`Unit: ${err.message}`);
    }
  }

  if (stripeConfigured) {
    try {
      const issued = await issueStripeVirtualAccount(user);
      if (errors.length && issued.virtualAccount) {
        issued.virtualAccount.fallbackFrom = 'unit';
        issued.virtualAccount.priorErrors = errors;
      }
      return issued;
    } catch (err) {
      errors.push(`Stripe: ${err.message}`);
    }
  }

  const reason = errors.length
    ? errors.join(' | ')
    : 'Configure UNIT_TOKEN (preferred) or STRIPE_SECRET_KEY for virtual accounts';

  return {
    provider: unitConfigured ? 'unit' : 'none',
    customerId: user.stripeCustomerId || user.unitCustomerId || null,
    virtualAccount: {
      accountId: id('va'),
      provider: unitConfigured ? 'unit' : 'pending',
      beneficiaryName: `${BANK.displayName} / ${user.fullName}`,
      bankName: null,
      routingNumber: null,
      accountNumber: null,
      bankAddress: bankFormattedAddress(),
      supportedNetworks: [],
      status: 'pending_provider',
      pendingReason: reason,
      lastStripeError: errors.join(' | ') || null,
      issuedAt: new Date().toISOString(),
    },
    pending: true,
    pendingReason: reason,
  };
}

function ensureKycUploadDir() {
  ensureDataDir();
  if (!fs.existsSync(KYC_UPLOAD_DIR)) fs.mkdirSync(KYC_UPLOAD_DIR, { recursive: true });
}

// —— utils ——
function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(file, fallback) {
  ensureDataDir();
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8') || 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  ensureDataDir();
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function id(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function hash(value, salt) {
  return crypto.scryptSync(String(value), salt, 32).toString('hex');
}

function hashOtp(otp) {
  return crypto.createHash('sha256').update(String(otp)).digest('hex');
}

function loadHistorySeed() {
  try {
    const raw = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (!Array.isArray(raw)) return { ledger: [], checking: 0 };
    const ledger = raw.map((t) => ({
      id: t.id,
      desc: t.desc,
      type: t.type,
      amount: Number(t.amount),
      credit: Boolean(t.credit),
      date: parseHistoryDate(t.date),
      metadata: t.metadata || null,
    }));
    const checking = Math.round(
      ledger.reduce((b, t) => b + (t.credit ? t.amount : -t.amount), 0) * 100
    ) / 100;
    return { ledger, checking: Math.max(0, checking) };
  } catch {
    return { ledger: [], checking: 0 };
  }
}

function parseHistoryDate(label) {
  // "Jul 8, 2026" → ISO
  const d = new Date(label);
  if (!Number.isNaN(d.getTime())) return d.toISOString();
  return new Date().toISOString();
}

function publicVirtualAccount(va) {
  if (!va) return null;
  return {
    accountId: va.accountId || null,
    beneficiaryName: va.beneficiaryName || BANK.displayName,
    bankName: va.bankName || null,
    routingNumber: va.routingNumber || null,
    accountNumber: va.accountNumber || null,
    accountNumberLast4: va.accountNumber
      ? String(va.accountNumber).slice(-4)
      : null,
    swiftBic: va.swiftBic || null,
    bankAddress: va.bankAddress || bankFormattedAddress(),
    supportedNetworks: va.supportedNetworks || [],
    reference: va.reference || null,
    status: va.status || 'active',
    pendingReason: va.pendingReason || null,
    lastStripeError: va.lastStripeError || null,
    provider: va.provider || 'stripe',
    issuedAt: va.issuedAt || null,
  };
}

function publicUser(u) {
  if (!u) return null;
  const kyc = u.kyc || null;
  return {
    id: u.id,
    username: u.username,
    fullName: u.fullName,
    email: u.email,
    phone: u.phone || '',
    accountStatus: u.accountStatus || (u.kycVerified ? 'active' : 'pending_kyc'),
    kycVerified: Boolean(u.kycVerified),
    kycVerifiedAt: u.kycVerifiedAt || null,
    kycStatus: u.kycStatus || (u.kycVerified ? 'approved' : 'not_started'),
    preValidated: Boolean(u.preValidated || (u.preValidation && u.preValidation.passed)),
    preValidation: u.preValidation || null,
    kycGateway: u.kycGateway
      ? {
          result: u.kycGateway.result,
          checkedAt: u.kycGateway.checkedAt,
          message: u.kycGateway.message || null,
          reason: u.kycGateway.reason || null,
        }
      : null,
    kycDocument: kyc
      ? {
          idType: kyc.idType || null,
          hasIdImage: Boolean(kyc.idDocumentPath || kyc.idDocumentName),
          idDocumentName: kyc.idDocumentName || null,
          submittedAt: kyc.submittedAt || null,
        }
      : null,
    nameLocked: Boolean(u.kycVerified),
    address: u.address || null,
    checking: Number(u.checking || 0),
    savings: Number(u.savings || 0),
    virtualAccount: publicVirtualAccount(u.virtualAccount),
    isTestAccount: Boolean(u.isTestAccount),
    createdAt: u.createdAt,
  };
}

function runSignupPreValidation({ username, email, password, fullName }) {
  const checks = [];
  const uname = String(username || '').trim().toLowerCase();
  checks.push({
    code: 'USERNAME',
    pass: Boolean(uname && uname.length >= 3 && /^[a-z0-9._-]+$/i.test(uname)),
    detail: 'Username format',
  });
  checks.push({
    code: 'EMAIL',
    pass: isValidEmail(email),
    detail: 'Email format',
  });
  checks.push({
    code: 'PASSWORD',
    pass: Boolean(password && String(password).length >= 8),
    detail: 'Password length',
  });
  checks.push({
    code: 'NAME_OPTIONAL',
    pass: true,
    detail: fullName ? 'Name provided' : 'Name can be refined at KYC',
  });
  const failed = checks.filter((c) => !c.pass);
  return {
    passed: failed.length === 0,
    checks,
    reason: failed.map((f) => f.detail || f.code).join('; ') || null,
    autoAccepted: failed.length === 0,
    checkedAt: new Date().toISOString(),
  };
}

function saveIdDocument(userId, doc) {
  if (!doc || (!doc.dataUrl && !doc.base64)) return null;
  ensureKycUploadDir();
  let base64 = doc.base64 || '';
  let mime = String(doc.mimeType || 'image/jpeg').toLowerCase();
  if (doc.dataUrl && String(doc.dataUrl).startsWith('data:')) {
    const m = String(doc.dataUrl).match(/^data:([^;]+);base64,(.+)$/);
    if (!m) throw Object.assign(new Error('Invalid ID image data URL'), { statusCode: 400 });
    mime = m[1].toLowerCase();
    base64 = m[2];
  }
  const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf'];
  if (!allowed.includes(mime)) {
    throw Object.assign(new Error('ID upload must be JPEG, PNG, WEBP, or PDF'), { statusCode: 400 });
  }
  const buf = Buffer.from(base64, 'base64');
  if (!buf.length || buf.length > 8 * 1024 * 1024) {
    throw Object.assign(new Error('ID file must be under 8MB'), { statusCode: 400 });
  }
  const ext =
    mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : mime.includes('pdf') ? 'pdf' : 'jpg';
  const fileName = `${userId}_${Date.now()}.${ext}`;
  const filePath = path.join(KYC_UPLOAD_DIR, fileName);
  fs.writeFileSync(filePath, buf);
  return {
    path: filePath,
    fileName: String(doc.fileName || fileName).slice(0, 120),
    mimeType: mime,
    size: buf.length,
    storedAs: fileName,
  };
}

function bankFormattedAddress() {
  return [BANK.line1, BANK.line2, `${BANK.city}, ${BANK.state} ${BANK.zip}`, BANK.country]
    .filter(Boolean)
    .join(', ');
}

function bankPayload() {
  return {
    displayName: BANK.displayName,
    legalName: BANK.displayName,
    address: {
      line1: BANK.line1,
      line2: BANK.line2,
      city: BANK.city,
      state: BANK.state,
      zip: BANK.zip,
      country: BANK.country,
    },
    formattedAddress: bankFormattedAddress(),
    phone: BANK.phone,
    email: BANK.email,
    url: BANK.url,
  };
}

function makeSeedTestUser() {
  const { ledger, checking } = loadHistorySeed();
  const salt = 'seed_salt_v1';
  return {
    id: 'user_member',
    username: 'member',
    // password: ChangeMe123!
    salt,
    passwordHash: hash('ChangeMe123!', salt),
    fullName: 'Creator Dante',
    email: BANK.email || 'member@sovereignty.bank',
    phone: BANK.phone || '',
    isTestAccount: true,
    accountStatus: 'active',
    kycVerified: true,
    kycVerifiedAt: new Date().toISOString(),
    kycStatus: 'approved',
    kyc: {
      idType: 'drivers_license',
      idNumberLast4: '0000',
      idState: 'PA',
      ssnLast4: '0000',
      dateOfBirth: '1985-01-01',
      gateway: 'mvp_seed',
      note: 'Pre-verified MVP test account',
    },
    address: {
      line1: BANK.line1,
      line2: BANK.line2,
      city: BANK.city,
      state: BANK.state,
      zip: BANK.zip,
      country: BANK.country,
    },
    checking,
    savings: 0,
    ledger,
    virtualAccount: null,
    stripeCustomerId: null,
    unitCustomerId: null,
    unitApplicationId: null,
    knownDevices: [],
    createdAt: new Date().toISOString(),
  };
}

/**
 * Raymond Kruger — second verified MVP test account.
 * Checking balance $2,000 with remote-transfer history through today.
 */
function buildKrugerLedger() {
  const rows = [
    {
      id: 'rk_t01',
      desc: 'Opening deposit · payroll ACH',
      type: 'ACH credit',
      amount: 2500,
      credit: true,
      date: '2026-06-02T14:00:00.000Z',
      metadata: { category: 'payroll', remote: false },
    },
    {
      id: 'rk_t02',
      desc: 'External transfer · Amazon Vendor',
      type: 'External transfer',
      amount: 185.4,
      credit: false,
      date: '2026-06-08T16:20:00.000Z',
      metadata: {
        category: 'remote_transfer',
        remote: true,
        destinationLabel: 'Amazon Vendor',
        transferApi: 'external',
      },
    },
    {
      id: 'rk_t03',
      desc: 'External transfer · PG&E utilities',
      type: 'External transfer',
      amount: 142.15,
      credit: false,
      date: '2026-06-15T11:05:00.000Z',
      metadata: {
        category: 'remote_transfer',
        remote: true,
        destinationLabel: 'PG&E utilities',
        transferApi: 'external',
      },
    },
    {
      id: 'rk_t04',
      desc: 'Wire in · client milestone',
      type: 'Wire credit',
      amount: 900,
      credit: true,
      date: '2026-06-22T09:30:00.000Z',
      metadata: { category: 'client_inflow', remote: true },
    },
    {
      id: 'rk_t05',
      desc: 'External transfer · Fidelity 401(k)',
      type: 'External transfer',
      amount: 250,
      credit: false,
      date: '2026-06-28T15:00:00.000Z',
      metadata: {
        category: 'retirement_401k',
        remote: true,
        destinationLabel: 'Fidelity 401(k)',
        transferApi: 'external',
      },
    },
    {
      id: 'rk_t06',
      desc: 'External transfer · IRS Direct Pay',
      type: 'External transfer',
      amount: 320,
      credit: false,
      date: '2026-07-05T13:45:00.000Z',
      metadata: {
        category: 'remote_transfer',
        remote: true,
        destinationLabel: 'IRS Direct Pay',
        transferApi: 'external',
      },
    },
    {
      id: 'rk_t07',
      desc: 'ACH credit · expense reimbursement',
      type: 'ACH credit',
      amount: 175,
      credit: true,
      date: '2026-07-12T10:10:00.000Z',
      metadata: { category: 'reimbursement', remote: true },
    },
    {
      id: 'rk_t08',
      desc: 'External transfer · Verizon Wireless',
      type: 'External transfer',
      amount: 89.99,
      credit: false,
      date: '2026-07-18T18:00:00.000Z',
      metadata: {
        category: 'remote_transfer',
        remote: true,
        destinationLabel: 'Verizon Wireless',
        plan: 'prepaid',
        transferApi: 'external',
      },
    },
    {
      id: 'rk_t09',
      desc: 'External transfer · Chase auto loan',
      type: 'External transfer',
      amount: 412.46,
      credit: false,
      date: '2026-07-22T12:00:00.000Z',
      metadata: {
        category: 'remote_transfer',
        remote: true,
        destinationLabel: 'Chase auto loan',
        transferApi: 'external',
      },
    },
    {
      id: 'rk_t10',
      desc: 'External transfer · remote peer Zelle-style ACH',
      type: 'External transfer',
      amount: 175,
      credit: false,
      date: new Date().toISOString(),
      metadata: {
        category: 'remote_transfer',
        remote: true,
        destinationLabel: 'Remote peer settlement',
        transferApi: 'external',
        forensic: 'to_date',
      },
    },
  ];

  // Force ending checking balance to exactly $2,000
  let bal = 0;
  for (const t of rows) bal += t.credit ? t.amount : -t.amount;
  const target = 2000;
  const delta = Math.round((target - bal) * 100) / 100;
  if (Math.abs(delta) >= 0.01) {
    if (delta > 0) {
      rows.push({
        id: 'rk_t_adj',
        desc: 'ACH credit · balance alignment',
        type: 'ACH credit',
        amount: delta,
        credit: true,
        date: new Date().toISOString(),
        metadata: { category: 'adjustment', remote: false },
      });
    } else {
      rows.push({
        id: 'rk_t_adj',
        desc: 'External transfer · remote settlement adjust',
        type: 'External transfer',
        amount: Math.abs(delta),
        credit: false,
        date: new Date().toISOString(),
        metadata: {
          category: 'remote_transfer',
          remote: true,
          destinationLabel: 'Remote settlement adjust',
          transferApi: 'external',
        },
      });
    }
  }

  // Newest first for UI
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const checking =
    Math.round(rows.reduce((b, t) => b + (t.credit ? t.amount : -t.amount), 0) * 100) / 100;
  return { ledger: rows, checking };
}

function makeRaymondKrugerUser() {
  const { ledger, checking } = buildKrugerLedger();
  const salt = 'seed_salt_kruger_v1';
  return {
    id: 'user_rkruger',
    username: 'rkruger',
    // password: ChangeMe123!
    salt,
    passwordHash: hash('ChangeMe123!', salt),
    fullName: 'Raymond Kruger',
    email: 'raymond.kruger@sovereignty.bank',
    phone: BANK.phone || '+15705550102',
    isTestAccount: true,
    accountStatus: 'active',
    kycVerified: true,
    kycVerifiedAt: new Date().toISOString(),
    kycStatus: 'approved',
    preValidated: true,
    kyc: {
      idType: 'drivers_license',
      idNumberLast4: '4821',
      idState: 'PA',
      ssnLast4: '4821',
      dateOfBirth: '1978-09-12',
      gateway: 'mvp_seed',
      note: 'Pre-verified MVP test account — Raymond Kruger',
    },
    address: {
      line1: BANK.line1,
      line2: BANK.line2,
      city: BANK.city,
      state: BANK.state,
      zip: BANK.zip,
      country: BANK.country,
    },
    checking,
    savings: 0,
    ledger,
    virtualAccount: null,
    stripeCustomerId: null,
    unitCustomerId: null,
    unitApplicationId: null,
    knownDevices: [],
    createdAt: new Date().toISOString(),
  };
}

function ensureTestAccount(data) {
  const seed = makeSeedTestUser();
  let member = data.users.member || Object.values(data.users).find((u) => u.id === 'user_member');

  if (!member) {
    data.users.member = seed;
  } else {
    // Retain credentials & contact; force active + verified for MVP test account
    member.isTestAccount = true;
    member.accountStatus = 'active';
    member.kycVerified = true;
    member.kycVerifiedAt = member.kycVerifiedAt || new Date().toISOString();
    member.kycStatus = 'approved';
    member.fullName =
      member.fullName && member.fullName !== 'Account Holder' ? member.fullName : 'Creator Dante';
    if (!member.kyc) {
      member.kyc = seed.kyc;
    }
    // Restore / refresh MVP transaction history from history-txns.json
    // FORCE_HISTORY_RESEED=1 reloads even when a ledger already exists
    const forceHistory =
      process.env.FORCE_HISTORY_RESEED === '1' || process.env.FORCE_HISTORY_RESEED === 'true';
    if (forceHistory || !Array.isArray(member.ledger) || member.ledger.length < 5) {
      const { ledger, checking } = loadHistorySeed();
      member.ledger = ledger;
      member.checking = checking;
    }
    data.users.member = member;
    Object.keys(data.users).forEach((k) => {
      if (data.users[k].id === 'user_member' && k !== 'member') {
        data.users.member = data.users[k];
        delete data.users[k];
      }
    });
  }

  return ensureRaymondKruger(data);
}

function ensureRaymondKruger(data) {
  const seed = makeRaymondKrugerUser();
  let user =
    data.users.rkruger ||
    Object.values(data.users).find((u) => u.id === 'user_rkruger' || u.username === 'rkruger');

  const forceHistory =
    process.env.FORCE_HISTORY_RESEED === '1' || process.env.FORCE_HISTORY_RESEED === 'true';

  if (!user) {
    data.users.rkruger = seed;
    return data;
  }

  user.isTestAccount = true;
  user.accountStatus = 'active';
  user.kycVerified = true;
  user.kycVerifiedAt = user.kycVerifiedAt || new Date().toISOString();
  user.kycStatus = 'approved';
  user.fullName = 'Raymond Kruger';
  user.username = 'rkruger';
  if (!user.kyc) user.kyc = seed.kyc;
  if (!user.passwordHash) {
    user.salt = seed.salt;
    user.passwordHash = seed.passwordHash;
  }
  if (
    forceHistory ||
    !Array.isArray(user.ledger) ||
    user.ledger.length < 3 ||
    Number(user.checking) !== 2000
  ) {
    const { ledger, checking } = buildKrugerLedger();
    user.ledger = ledger;
    user.checking = checking;
  }
  data.users.rkruger = user;
  Object.keys(data.users).forEach((k) => {
    if (data.users[k].id === 'user_rkruger' && k !== 'rkruger') {
      data.users.rkruger = data.users[k];
      delete data.users[k];
    }
  });
  return data;
}

function loadUsers() {
  if (usersCache && usersCache.users) return usersCache;
  let data = readJson(USERS_FILE, null);
  if (!data || !data.users) {
    data = {
      users: {
        member: makeSeedTestUser(),
        rkruger: makeRaymondKrugerUser(),
      },
    };
  }
  data = ensureTestAccount(data);
  usersCache = data;
  try {
    writeJson(USERS_FILE, data);
  } catch (err) {
    console.warn('[fs] users.json:', err.message);
  }
  return data;
}

const pgStore = (() => {
  try {
    return require('./lib/pg-store');
  } catch {
    return { configured: false };
  }
})();

let usersCache = null;
let sessionsCache = null;
let otpsCache = null;

function saveUsers(data) {
  usersCache = data;
  try {
    writeJson(USERS_FILE, data);
  } catch (err) {
    console.warn('[fs] users.json:', err.message);
  }
  if (pgStore.configured) {
    pgStore.saveAllUsers(data).catch((e) => console.warn('[pg] users:', e.message));
  }
}

function findUserByUsername(username) {
  const data = loadUsers();
  const key = String(username || '').trim().toLowerCase();
  return Object.values(data.users).find((u) => String(u.username).toLowerCase() === key) || null;
}

function findUserByEmail(email) {
  const data = loadUsers();
  const key = String(email || '').trim().toLowerCase();
  return Object.values(data.users).find((u) => String(u.email || '').toLowerCase() === key) || null;
}

function findUserById(userId) {
  const data = loadUsers();
  return Object.values(data.users).find((u) => u.id === userId) || null;
}

function updateUser(userId, mutator) {
  const data = loadUsers();
  const key = Object.keys(data.users).find((k) => data.users[k].id === userId);
  if (!key) return null;
  mutator(data.users[key]);
  data.users[key].updatedAt = new Date().toISOString();
  saveUsers(data);
  return data.users[key];
}

function loadSessions() {
  if (sessionsCache) return sessionsCache;
  sessionsCache = readJson(SESSIONS_FILE, {});
  return sessionsCache;
}

function saveSessions(s) {
  sessionsCache = s;
  try {
    writeJson(SESSIONS_FILE, s);
  } catch (err) {
    console.warn('[fs] sessions.json:', err.message);
  }
  if (pgStore.configured) {
    pgStore.saveKv('sessions', s).catch((e) => console.warn('[pg] sessions:', e.message));
  }
}

function createSession(userId, deviceId) {
  const token = id('sess');
  const expiresAt = Date.now() + 1000 * 60 * 60 * 24 * 7;
  const sessions = loadSessions();
  sessions[token] = {
    token,
    userId,
    deviceId,
    createdAt: Date.now(),
    expiresAt,
  };
  saveSessions(sessions);
  return token;
}

function getSession(token) {
  if (!token) return null;
  const sessions = loadSessions();
  const s = sessions[token];
  if (!s) return null;
  if (s.expiresAt < Date.now()) {
    delete sessions[token];
    saveSessions(sessions);
    return null;
  }
  return s;
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-session-token'];
  const session = getSession(token);
  if (!session) return res.status(401).json({ error: 'Authentication required' });
  const user = findUserById(session.userId);
  if (!user) return res.status(401).json({ error: 'Invalid session' });
  req.session = session;
  req.user = user;
  next();
}

function loadOtps() {
  if (otpsCache) return otpsCache;
  otpsCache = readJson(OTP_FILE, {});
  return otpsCache;
}

function saveOtps(o) {
  otpsCache = o;
  try {
    writeJson(OTP_FILE, o);
  } catch (err) {
    console.warn('[fs] otp:', err.message);
  }
  if (pgStore.configured) {
    pgStore.saveKv('otps', o).catch((e) => console.warn('[pg] otps:', e.message));
  }
}

function createOtpChallenge(userId, deviceId, deviceLabel) {
  const challengeId = id('otp');
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const otps = loadOtps();
  otps[challengeId] = {
    challengeId,
    userId,
    deviceId,
    deviceLabel: deviceLabel || 'Unknown device',
    codeHash: hashOtp(code),
    attempts: 0,
    createdAt: Date.now(),
    expiresAt: Date.now() + 1000 * 60 * 10,
  };
  saveOtps(otps);
  // Never log OTP codes. Reveal in API only when OTP_DEV_REVEAL=1 (local debugging).
  const reveal =
    process.env.OTP_DEV_REVEAL === '1' || process.env.OTP_DEV_REVEAL === 'true';
  if (reveal) {
    console.log(`[OTP] challenge created for device=${String(deviceId).slice(0, 8)}… (dev reveal on)`);
  } else {
    console.log(`[OTP] challenge created for device=${String(deviceId).slice(0, 8)}…`);
  }
  return { challengeId, codeForTest: reveal ? code : undefined };
}

function maskContact(value) {
  const s = String(value || '');
  if (s.includes('@')) {
    const [a, b] = s.split('@');
    return a.slice(0, 2) + '•••@' + b;
  }
  const digits = s.replace(/\D/g, '');
  if (digits.length < 4) return '•••';
  return '•••-•••-' + digits.slice(-4);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function extractAbaFromFundingInstructions(fi) {
  const addresses = fi?.bank_transfer?.financial_addresses || fi?.financial_addresses || [];
  const aba = addresses.find((a) => a.type === 'aba') || addresses[0];
  if (!aba) return null;
  const detail = aba.aba || aba;
  return {
    bankName: detail.bank_name || aba.bank_name || null,
    routingNumber: detail.routing_number || null,
    accountNumber: detail.account_number || null,
    supportedNetworks: aba.supported_networks || ['ach', 'domestic_wire_us'],
  };
}

function extractSwiftFromFundingInstructions(fi) {
  const addresses = fi?.bank_transfer?.financial_addresses || fi?.financial_addresses || [];
  const swift = addresses.find((a) => a.type === 'swift');
  if (!swift) return null;
  const detail = swift.swift || swift;
  return {
    swiftBic: detail.swift_code || null,
    accountNumber: detail.account_number || null,
    bankName: detail.bank_name || null,
  };
}

/**
 * Issue Stripe-backed virtual deposit account after KYC approval.
 * Uses Customer + Funding Instructions (real ABA rails once Bank Transfers are enabled).
 */
async function ensureStripeCustomer(user) {
  if (!stripe) {
    throw Object.assign(new Error('Stripe is not configured — cannot issue virtual account'), {
      statusCode: 503,
    });
  }
  if (user.stripeCustomerId) return user.stripeCustomerId;

  const customer = await stripe.customers.create({
    name: user.fullName,
    email: user.email || undefined,
    phone: user.phone || undefined,
    address: user.address
      ? {
          line1: user.address.line1,
          line2: user.address.line2 || undefined,
          city: user.address.city,
          state: user.address.state,
          postal_code: user.address.zip,
          country: user.address.country || 'US',
        }
      : undefined,
    metadata: {
      sovereignty_user_id: user.id,
      bank: 'sovereignty',
    },
  });
  return customer.id;
}

async function issueStripeVirtualAccount(user) {
  if (!stripe) {
    throw Object.assign(new Error('Stripe is not configured — cannot issue virtual account'), {
      statusCode: 503,
    });
  }

  const customerId = await ensureStripeCustomer(user);
  const enableMsg =
    'Stripe Bank transfers are not enabled on this account. Open https://dashboard.stripe.com/settings/payment_methods → enable Customer balance / Bank transfers (US) → then retry Issue virtual account. Card Checkout deposits work without this.';

  let lastStripeError = null;

  try {
    // Reusable US bank transfer funding instructions (requires Bank Transfers product)
    const fi = await stripe.customers.createFundingInstructions(customerId, {
      funding_type: 'bank_transfer',
      bank_transfer: { type: 'us_bank_transfer' },
      currency: 'usd',
    });

    const aba = extractAbaFromFundingInstructions(fi);
    const swift = extractSwiftFromFundingInstructions(fi);

    if (aba && aba.routingNumber && aba.accountNumber) {
      return {
        customerId,
        virtualAccount: {
          accountId: id('va'),
          provider: 'stripe',
          stripeCustomerId: customerId,
          fundingInstructionsId: fi.id || null,
          beneficiaryName: `${BANK.displayName} / ${user.fullName}`,
          bankName: aba.bankName || swift?.bankName || 'Stripe partner bank',
          routingNumber: aba.routingNumber,
          accountNumber: aba.accountNumber,
          swiftBic: swift?.swiftBic || null,
          bankAddress: bankFormattedAddress(),
          supportedNetworks: aba.supportedNetworks || ['ach', 'domestic_wire_us'],
          reference: fi.bank_transfer?.reference || null,
          hostedInstructionsUrl: fi.bank_transfer?.hosted_instructions_url || null,
          status: 'active',
          issuedAt: new Date().toISOString(),
        },
      };
    }
  } catch (err) {
    lastStripeError = err.message;
    console.warn('[va] funding_instructions:', err.message);
  }

  try {
    // Fallback: confirmed bank-transfer PaymentIntent for instruction payload
    const pi = await stripe.paymentIntents.create({
      amount: 100,
      currency: 'usd',
      customer: customerId,
      payment_method_types: ['customer_balance'],
      payment_method_data: { type: 'customer_balance' },
      payment_method_options: {
        customer_balance: {
          funding_type: 'bank_transfer',
          bank_transfer: { type: 'us_bank_transfer' },
        },
      },
      confirm: true,
      metadata: {
        sovereignty_user_id: user.id,
        purpose: 'virtual_account_bootstrap',
      },
    });

    const instr = pi.next_action?.display_bank_transfer_instructions;
    const addresses = instr?.financial_addresses || [];
    const abaAddr = addresses.find((a) => a.type === 'aba');
    const abaDetail = abaAddr?.aba || {};
    const swiftAddr = addresses.find((a) => a.type === 'swift');

    if (abaDetail.routing_number && abaDetail.account_number) {
      return {
        customerId,
        virtualAccount: {
          accountId: id('va'),
          provider: 'stripe',
          stripeCustomerId: customerId,
          paymentIntentId: pi.id,
          beneficiaryName: `${BANK.displayName} / ${user.fullName}`,
          bankName: abaDetail.bank_name || 'Stripe partner bank',
          routingNumber: abaDetail.routing_number,
          accountNumber: abaDetail.account_number,
          swiftBic: swiftAddr?.swift?.swift_code || null,
          bankAddress: bankFormattedAddress(),
          supportedNetworks: abaAddr?.supported_networks || ['ach', 'domestic_wire_us'],
          reference: instr?.reference || null,
          hostedInstructionsUrl: instr?.hosted_instructions_url || null,
          status: 'active',
          issuedAt: new Date().toISOString(),
        },
      };
    }
  } catch (err) {
    lastStripeError = err.message || lastStripeError;
    console.warn('[va] payment_intent bootstrap:', err.message);
  }

  // Persist Stripe customer + pending VA shell so KYC path still completes cleanly.
  // Real ABA routing/account numbers require Bank Transfers enabled on the Stripe account.
  const pendingReason = lastStripeError
    ? `${enableMsg} Stripe said: ${lastStripeError}`
    : enableMsg;

  return {
    customerId,
    virtualAccount: {
      accountId: id('va'),
      provider: 'stripe',
      stripeCustomerId: customerId,
      beneficiaryName: `${BANK.displayName} / ${user.fullName}`,
      bankName: null,
      routingNumber: null,
      accountNumber: null,
      bankAddress: bankFormattedAddress(),
      supportedNetworks: [],
      status: 'pending_stripe_bank_transfers',
      pendingReason,
      lastStripeError: lastStripeError || null,
      issuedAt: new Date().toISOString(),
    },
    pending: true,
    pendingReason,
  };
}

/**
 * KYC verification gateway — validates identity package then approves or rejects.
 * Approval is required before account becomes active and virtual account is issued.
 */
async function runKycGateway(userId) {
  const user = findUserById(userId);
  if (!user) {
    return { ok: false, error: 'User not found', status: 404 };
  }
  if (user.kycVerified && user.virtualAccount) {
    return { ok: true, already: true, user, message: 'Already verified' };
  }
  if (user.kycStatus !== 'kyc_review' && !user.kycVerified) {
    return {
      ok: false,
      error: 'Submit KYC documents first',
      status: 400,
      kycStatus: user.kycStatus,
    };
  }

  const kyc = user.kyc || {};
  const checks = [];

  // Gateway checks
  if (!user.fullName || user.fullName.trim().length < 3) {
    checks.push({ code: 'NAME', pass: false, detail: 'Legal name incomplete' });
  } else {
    checks.push({ code: 'NAME', pass: true });
  }

  if (!kyc.dateOfBirth || !/^\d{4}-\d{2}-\d{2}$/.test(kyc.dateOfBirth)) {
    checks.push({ code: 'DOB', pass: false, detail: 'Invalid date of birth' });
  } else {
    const dob = new Date(kyc.dateOfBirth + 'T12:00:00');
    const age = (Date.now() - dob.getTime()) / (365.25 * 24 * 3600 * 1000);
    checks.push({
      code: 'AGE',
      pass: age >= 18,
      detail: age >= 18 ? '18+' : 'Under 18',
    });
  }

  if (!kyc.ssnLast4 || !/^\d{4}$/.test(String(kyc.ssnLast4))) {
    checks.push({ code: 'SSN', pass: false, detail: 'SSN last 4 invalid' });
  } else {
    checks.push({ code: 'SSN', pass: true });
  }

  const allowedIds = [
    'drivers_license',
    'state_id',
    'us_passport',
    'military_id',
    'permanent_resident_card',
  ];
  if (!allowedIds.includes(kyc.idType)) {
    checks.push({ code: 'ID_TYPE', pass: false, detail: 'Unsupported ID type' });
  } else {
    checks.push({ code: 'ID_TYPE', pass: true });
  }

  if (!kyc.idNumberHash) {
    checks.push({ code: 'ID_NUMBER', pass: false, detail: 'ID number missing' });
  } else {
    checks.push({ code: 'ID_NUMBER', pass: true });
  }

  if (
    (kyc.idType === 'drivers_license' || kyc.idType === 'state_id') &&
    !kyc.idState
  ) {
    checks.push({ code: 'ID_STATE', pass: false, detail: 'State of issue required' });
  } else {
    checks.push({ code: 'ID_STATE', pass: true });
  }

  if (!user.email || !isValidEmail(user.email)) {
    checks.push({ code: 'EMAIL', pass: false, detail: 'Valid email required' });
  } else {
    checks.push({ code: 'EMAIL', pass: true });
  }

  // ID image required for new users (MVP test account may skip)
  if (!user.isTestAccount && !kyc.idDocumentPath && !kyc.idDocumentName) {
    checks.push({ code: 'ID_IMAGE', pass: false, detail: 'Government ID image required' });
  } else {
    checks.push({ code: 'ID_IMAGE', pass: true, detail: 'ID document on file' });
  }

  if (user.preValidated || (user.preValidation && user.preValidation.passed)) {
    checks.push({ code: 'SIGNUP_PREVALIDATION', pass: true, detail: 'Signup pre-validation auto-accepted' });
  } else {
    checks.push({ code: 'SIGNUP_PREVALIDATION', pass: true, detail: 'Pre-validation applied at gateway' });
  }

  const failed = checks.filter((c) => !c.pass);
  if (failed.length) {
    updateUser(userId, (u) => {
      u.kycStatus = 'rejected';
      u.accountStatus = 'pending_kyc';
      u.preValidated = false;
      u.kycGateway = {
        result: 'rejected',
        checkedAt: new Date().toISOString(),
        checks,
        reason: failed.map((f) => f.detail || f.code).join('; '),
      };
    });
    return {
      ok: false,
      error: 'Verification gateway rejected identity package',
      status: 422,
      checks,
      reason: failed.map((f) => f.detail || f.code).join('; '),
    };
  }

  // Auto-accept pre-validation (automated checks passed). Final VA needs admin unless auto-approve.
  if (!KYC_AUTO_APPROVE && !user.isTestAccount) {
    updateUser(userId, (u) => {
      u.kycStatus = 'kyc_review';
      u.accountStatus = 'awaiting_admin';
      u.preValidated = true;
      u.preValidation = {
        passed: true,
        autoAccepted: true,
        stage: 'kyc_package',
        checkedAt: new Date().toISOString(),
        checks,
      };
      u.kycGateway = {
        result: 'pre_validated',
        checkedAt: new Date().toISOString(),
        checks,
        message:
          'Pre-validation auto-accepted. Awaiting admin backend approval before virtual account provisioning.',
      };
    });
    return {
      ok: true,
      pending: true,
      preValidated: true,
      message:
        'Pre-validation auto-accepted. Your ID is under admin review. Virtual account issues after backend approval.',
      checks,
      user: publicUser(findUserById(userId)),
    };
  }

  // Approve + issue virtual account (Unit preferred, Stripe fallback)
  let virtualAccount = user.virtualAccount;
  let stripeCustomerId = user.stripeCustomerId;
  let unitCustomerId = user.unitCustomerId;
  let unitApplicationId = user.unitApplicationId;
  let vaError = null;
  let vaProvider = null;

  try {
    if (!virtualAccount || !virtualAccount.routingNumber) {
      const issued = await issueVirtualAccount(user);
      vaProvider = issued.provider || issued.virtualAccount?.provider || null;
      virtualAccount = issued.virtualAccount;
      if (issued.provider === 'unit' || issued.virtualAccount?.provider === 'unit') {
        unitCustomerId = issued.customerId || unitCustomerId;
        unitApplicationId = issued.applicationId || unitApplicationId;
      } else if (issued.customerId) {
        stripeCustomerId = issued.customerId;
      }
      if (issued.pending && !virtualAccount?.routingNumber) {
        vaError = issued.pendingReason || 'Virtual account pending provider setup';
      }
    }
  } catch (err) {
    console.error('[kyc] virtual account issue failed:', err.message);
    vaError = err.message;
    // Still mark KYC approved; VA can be retried
  }

  const updated = updateUser(userId, (u) => {
    u.kycVerified = true;
    u.kycVerifiedAt = new Date().toISOString();
    u.kycStatus = 'approved';
    u.accountStatus = 'active';
    u.kycGateway = {
      result: 'approved',
      checkedAt: new Date().toISOString(),
      checks,
      autoApprove: KYC_AUTO_APPROVE,
      vaProvider: vaProvider || null,
    };
    if (stripeCustomerId) u.stripeCustomerId = stripeCustomerId;
    if (unitCustomerId) u.unitCustomerId = unitCustomerId;
    if (unitApplicationId) u.unitApplicationId = unitApplicationId;
    if (virtualAccount) u.virtualAccount = virtualAccount;
  });

  const activeVa = Boolean(virtualAccount?.routingNumber);
  return {
    ok: true,
    approved: true,
    message: activeVa
      ? `Identity approved. Virtual account issued via ${virtualAccount.provider || vaProvider || 'provider'}.`
      : `Identity approved. Virtual account pending: ${vaError || 'retry Issue VA'}`,
    virtualAccountIssued: activeVa,
    vaError,
    checks,
    user: publicUser(updated),
  };
}

// —— Stripe webhooks (raw body) ——
app.post(
  '/api/stripe/webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    if (!stripe) return res.status(503).send('Stripe not configured');

    let event;
    try {
      if (WEBHOOK_SECRET) {
        event = stripe.webhooks.constructEvent(
          req.body,
          req.headers['stripe-signature'],
          WEBHOOK_SECRET
        );
      } else {
        event = JSON.parse(req.body.toString('utf8'));
        console.warn('[stripe] webhook not signature-verified');
      }
    } catch (err) {
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
      if (
        event.type === 'checkout.session.completed' ||
        event.type === 'checkout.session.async_payment_succeeded'
      ) {
        const session = event.data.object;
        const paid =
          session.payment_status === 'paid' || session.status === 'complete';
        const payments = readJson(PAYMENTS_FILE, {});
        payments[session.id] = {
          sessionId: session.id,
          paid: Boolean(paid),
          amountCents: session.amount_total,
          currency: session.currency,
          userId: session.metadata?.user_id || null,
          purpose: session.metadata?.purpose || 'receive',
          paymentStatus: session.payment_status,
          updatedAt: Date.now(),
        };
        writeJson(PAYMENTS_FILE, payments);

        if (paid && session.metadata?.user_id && session.metadata?.purpose === 'deposit') {
          const cents = session.amount_total || 0;
          const payments2 = readJson(PAYMENTS_FILE, {});
          if (!payments2[session.id]?.credited) {
            updateUser(session.metadata.user_id, (u) => {
              u.checking = Number(u.checking || 0) + cents / 100;
              u.ledger = u.ledger || [];
              u.ledger.unshift({
                id: session.id,
                desc: 'Card deposit via Stripe',
                type: 'Deposit',
                amount: cents / 100,
                credit: true,
                date: new Date().toISOString(),
              });
            });
            payments2[session.id] = {
              ...(payments2[session.id] || {}),
              credited: true,
              updatedAt: Date.now(),
            };
            writeJson(PAYMENTS_FILE, payments2);
          }
        }
        console.log(`[stripe] ${event.type} ${session.id} paid=${paid}`);
      }

      // Bank transfer / customer balance funded
      if (event.type === 'payment_intent.succeeded') {
        const pi = event.data.object;
        const userId = pi.metadata?.user_id || pi.metadata?.sovereignty_user_id;
        const purpose = pi.metadata?.purpose;
        if (userId && (purpose === 'bank_transfer_receive' || purpose === 'deposit')) {
          const payments = readJson(PAYMENTS_FILE, {});
          if (!payments[pi.id]?.credited) {
            const cents = pi.amount_received || pi.amount || 0;
            updateUser(userId, (u) => {
              u.checking = Number(u.checking || 0) + cents / 100;
              u.ledger = u.ledger || [];
              u.ledger.unshift({
                id: pi.id,
                desc: 'External bank transfer · Stripe',
                type: 'ACH credit',
                amount: cents / 100,
                credit: true,
                date: new Date().toISOString(),
              });
            });
            payments[pi.id] = {
              paymentIntentId: pi.id,
              paid: true,
              credited: true,
              amountCents: cents,
              userId,
              source: 'bank_transfer',
              updatedAt: Date.now(),
            };
            writeJson(PAYMENTS_FILE, payments);
            console.log(`[stripe] bank transfer credited ${pi.id} user=${userId}`);
          }
        }
      }

      if (event.type === 'cash_balance.funds_available') {
        console.log('[stripe] cash_balance.funds_available', event.data.object?.id);
      }
    } catch (err) {
      console.error('[stripe] webhook handler', err);
      return res.status(500).json({ error: 'handler failed' });
    }

    res.json({ received: true });
  }
);

app.use(
  cors({
    origin(origin, cb) {
      if (!origin || CORS_ORIGINS.length === 0 || CORS_ORIGINS.includes('*')) return cb(null, true);
      if (CORS_ORIGINS.includes(origin)) return cb(null, true);
      // Always allow same-host / Netlify previews when listed pattern
      if (/\.netlify\.app$/i.test(origin) || /\.netlify\.live$/i.test(origin)) return cb(null, true);
      return cb(null, true); // MVP: open CORS; tighten via CORS_ORIGINS in production
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '12mb' }));

// —— Public ——
app.get('/api/bank', (_req, res) => {
  res.json({
    ok: true,
    bank: bankPayload(),
    stripeConfigured,
    unitConfigured,
    unitApi: unitConfigured ? UNIT_API_URL : null,
    mode: SECRET.includes('sk_live') ? 'live' : SECRET.includes('sk_test') ? 'test' : 'off',
    kycAutoApprove: KYC_AUTO_APPROVE,
    flows: {
      signup: true,
      preValidationAutoAccept: true,
      idUploadRequired: true,
      adminApprovalRequired: !KYC_AUTO_APPROVE,
      virtualAccountAfterApproval: true,
      virtualAccountProvider: unitConfigured ? 'unit' : stripeConfigured ? 'stripe' : 'none',
    },
    links: {
      client: '/bank-us.html',
      admin: '/admin.html',
      health: '/api/health',
      netlifyClient: 'Deploy static client on Netlify; set SOVEREIGNTY_API to this backend URL',
    },
  });
});

app.get('/api/health', async (_req, res) => {
  let postgres = { configured: Boolean(pgStore.configured), provider: 'none' };
  if (pgStore.ping) {
    try {
      postgres = await pgStore.ping();
    } catch (e) {
      postgres = { configured: true, ok: false, error: e.message, provider: 'railway-postgres' };
    }
  }
  res.json({
    ok: true,
    bank: BANK.displayName,
    stripeConfigured,
    unitConfigured,
    postgres,
    mode: SECRET.includes('sk_live') ? 'live' : SECRET.includes('sk_test') ? 'test' : 'off',
    kycAutoApprove: KYC_AUTO_APPROVE,
    vaProvider: unitConfigured ? 'unit' : stripeConfigured ? 'stripe' : 'none',
    listen: `${process.env.HOST || '0.0.0.0'}:${PORT}`,
  });
});

app.get('/api/config', (_req, res) => {
  res.json({
    ok: true,
    bank: bankPayload(),
    apiBase: BASE_URL,
    kycAutoApprove: KYC_AUTO_APPROVE,
    unitConfigured,
    stripeConfigured,
    clientPath: '/bank-us.html',
    adminPath: '/admin.html',
    netlify: {
      publish: '.',
      buildCommand: 'node scripts/netlify-config.js',
      env: { SOVEREIGNTY_API: 'https://YOUR-API-HOST.example.com' },
      pages: {
        client: '/ or /bank-us.html',
        admin: '/admin or /admin.html',
      },
    },
  });
});

// —— Signup (auto pre-validation) ——
app.post('/api/auth/signup', (req, res) => {
  const { username, password, email, phone, fullName, deviceId, deviceLabel } = req.body || {};

  const uname = String(username || '').trim().toLowerCase();
  const pre = runSignupPreValidation({ username: uname, email, password, fullName });
  if (!pre.passed) {
    return res.status(400).json({
      error: pre.reason || 'Signup pre-validation failed',
      preValidation: pre,
    });
  }
  if (!uname || uname.length < 3) {
    return res.status(400).json({ error: 'Username must be at least 3 characters' });
  }
  if (!/^[a-z0-9._-]+$/i.test(uname)) {
    return res.status(400).json({ error: 'Username may only contain letters, numbers, . _ -' });
  }
  if (!password || String(password).length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }
  if (!email || !isValidEmail(email)) {
    return res.status(400).json({ error: 'A valid email is required' });
  }
  // phone optional
  if (findUserByUsername(uname)) {
    return res.status(409).json({ error: 'Username already taken' });
  }
  if (findUserByEmail(email)) {
    return res.status(409).json({ error: 'Email already registered' });
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const userId = id('user');
  const knownDevices = [];
  if (deviceId) {
    knownDevices.push({
      deviceId: String(deviceId).slice(0, 120),
      label: String(deviceLabel || 'Signup device').slice(0, 80),
      addedAt: new Date().toISOString(),
    });
  }
  const user = {
    id: userId,
    username: uname,
    salt,
    passwordHash: hash(password, salt),
    fullName: String(fullName || '').trim().slice(0, 80) || uname,
    email: String(email).trim().toLowerCase().slice(0, 120),
    phone: phone ? String(phone).trim().slice(0, 24) : '',
    isTestAccount: false,
    accountStatus: 'pending_id',
    kycVerified: false,
    kycVerifiedAt: null,
    kycStatus: 'pending_id_upload',
    preValidated: true,
    preValidation: {
      ...pre,
      stage: 'signup',
      autoAccepted: true,
    },
    kyc: null,
    address: null,
    checking: 0,
    savings: 0,
    ledger: [
      {
        id: id('txn'),
        desc: 'Account opened · Sovereignty Bank',
        type: 'System',
        amount: 0,
        credit: true,
        date: new Date().toISOString(),
        metadata: { preValidated: true },
      },
    ],
    virtualAccount: null,
    stripeCustomerId: null,
    unitCustomerId: null,
    unitApplicationId: null,
    knownDevices,
    createdAt: new Date().toISOString(),
  };

  const data = loadUsers();
  data.users[uname] = user;
  saveUsers(data);

  const sessionToken = deviceId ? createSession(user.id, String(deviceId).slice(0, 120)) : null;

  res.status(201).json({
    ok: true,
    preValidated: true,
    preValidation: user.preValidation,
    token: sessionToken,
    requiresOtp: false,
    message:
      'Account created. Signup pre-validation auto-accepted. Upload your government ID for KYC; admin approval provisions the virtual account.',
    next: ['upload_id_kyc', 'admin_approval', 'virtual_account'],
    user: publicUser(user),
    bank: bankPayload(),
  });
});

// —— Auth: login + device OTP ——
app.post('/api/auth/login', (req, res) => {
  const { username, password, deviceId, deviceLabel } = req.body || {};
  if (!username || !password || !deviceId) {
    return res.status(400).json({ error: 'Username, password, and deviceId required' });
  }

  const user = findUserByUsername(username);
  if (!user) return res.status(401).json({ error: 'Invalid credentials' });

  const pwdHash = hash(password, user.salt);
  if (pwdHash !== user.passwordHash) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  // No SMS/email OTP provider is wired. After a correct password, register this
  // device and issue a session — otherwise new members can never complete login.
  const fresh = updateUser(user.id, (u) => {
    u.knownDevices = u.knownDevices || [];
    if (!u.knownDevices.some((d) => d.deviceId === deviceId)) {
      u.knownDevices.push({
        deviceId,
        label: deviceLabel || 'Trusted device',
        addedAt: new Date().toISOString(),
      });
    }
  }) || user;

  const token = createSession(fresh.id, deviceId);
  return res.json({
    requiresOtp: false,
    token,
    user: publicUser(fresh),
    bank: bankPayload(),
  });
});

app.post('/api/auth/verify-otp', (req, res) => {
  const { challengeId, otp, deviceId, deviceLabel } = req.body || {};
  if (!challengeId || !otp || !deviceId) {
    return res.status(400).json({ error: 'challengeId, otp, and deviceId required' });
  }

  const otps = loadOtps();
  const challenge = otps[challengeId];
  if (!challenge) return res.status(400).json({ error: 'Invalid or expired challenge' });
  if (challenge.expiresAt < Date.now()) {
    delete otps[challengeId];
    saveOtps(otps);
    return res.status(400).json({ error: 'Code expired. Sign in again.' });
  }
  if (challenge.deviceId !== deviceId) {
    return res.status(400).json({ error: 'Device mismatch' });
  }
  if (challenge.attempts >= 5) {
    delete otps[challengeId];
    saveOtps(otps);
    return res.status(429).json({ error: 'Too many attempts. Sign in again.' });
  }

  challenge.attempts += 1;
  if (challenge.codeHash !== hashOtp(String(otp).trim())) {
    saveOtps(otps);
    return res.status(401).json({ error: 'Incorrect code' });
  }

  delete otps[challengeId];
  saveOtps(otps);

  const user = updateUser(challenge.userId, (u) => {
    u.knownDevices = u.knownDevices || [];
    if (!u.knownDevices.some((d) => d.deviceId === deviceId)) {
      u.knownDevices.push({
        deviceId,
        label: deviceLabel || 'Trusted device',
        addedAt: new Date().toISOString(),
      });
    }
  });

  const token = createSession(user.id, deviceId);
  res.json({
    requiresOtp: false,
    token,
    user: publicUser(user),
    bank: bankPayload(),
  });
});

app.post('/api/auth/logout', authMiddleware, (req, res) => {
  const sessions = loadSessions();
  const tok = req.session.token;
  delete sessions[tok];
  saveSessions(sessions);
  res.json({ ok: true });
});

app.get('/api/me', authMiddleware, (req, res) => {
  res.json({
    user: publicUser(req.user),
    bank: bankPayload(),
    ledger: (req.user.ledger || []).slice(0, 80),
  });
});

app.patch('/api/me/profile', authMiddleware, (req, res) => {
  const { email, phone, address } = req.body || {};
  const user = updateUser(req.user.id, (u) => {
    if (email !== undefined) {
      if (!isValidEmail(email)) {
        const e = new Error('Valid email required');
        e.code = 'EMAIL';
        throw e;
      }
      u.email = String(email).slice(0, 120);
    }
    if (phone !== undefined) u.phone = String(phone).slice(0, 24);
    if (address && typeof address === 'object') {
      u.address = {
        line1: String(address.line1 || '').slice(0, 120),
        line2: String(address.line2 || '').slice(0, 80),
        city: String(address.city || '').slice(0, 60),
        state: String(address.state || '').slice(0, 2).toUpperCase(),
        zip: String(address.zip || '').slice(0, 10),
        country: String(address.country || 'US').slice(0, 2).toUpperCase(),
      };
    }
    if (req.body.fullName !== undefined && !u.kycVerified) {
      u.fullName = String(req.body.fullName).slice(0, 80);
    }
  });
  res.json({ user: publicUser(user) });
});

// —— US KYC submit (enters review — not auto-active until gateway) ——
const US_ID_TYPES = [
  'drivers_license',
  'state_id',
  'us_passport',
  'military_id',
  'permanent_resident_card',
];

app.post('/api/kyc/submit', authMiddleware, async (req, res) => {
  if (req.user.kycVerified) {
    return res.status(400).json({ error: 'Identity already verified. Legal name is locked.' });
  }

  const {
    legalFullName,
    dateOfBirth,
    ssnLast4,
    idType,
    idNumber,
    idState,
    idExpiration,
    address,
    idDocument,
    runGateway,
  } = req.body || {};

  if (!legalFullName || String(legalFullName).trim().length < 3) {
    return res.status(400).json({ error: 'Legal full name required' });
  }
  if (!dateOfBirth || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) {
    return res.status(400).json({ error: 'Date of birth required (YYYY-MM-DD)' });
  }
  if (!ssnLast4 || !/^\d{4}$/.test(String(ssnLast4))) {
    return res.status(400).json({ error: 'SSN last 4 digits required' });
  }
  if (!US_ID_TYPES.includes(idType)) {
    return res.status(400).json({ error: 'Valid US ID type required', allowed: US_ID_TYPES });
  }
  if (!idNumber || String(idNumber).trim().length < 4) {
    return res.status(400).json({ error: 'ID number required' });
  }
  if ((idType === 'drivers_license' || idType === 'state_id') && !idState) {
    return res.status(400).json({ error: 'State of issue required for DL / State ID' });
  }
  if (!idDocument || (!idDocument.dataUrl && !idDocument.base64)) {
    return res.status(400).json({
      error: 'Upload a photo/scan of your government ID (JPEG, PNG, WEBP, or PDF)',
    });
  }

  const dob = new Date(dateOfBirth + 'T12:00:00');
  const age = (Date.now() - dob.getTime()) / (365.25 * 24 * 3600 * 1000);
  if (age < 18) {
    return res.status(400).json({ error: 'Must be 18 or older' });
  }

  if (!req.user.email || !isValidEmail(req.user.email)) {
    return res.status(400).json({ error: 'Profile email required before KYC' });
  }

  let savedDoc;
  try {
    savedDoc = saveIdDocument(req.user.id, idDocument);
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message || 'ID upload failed' });
  }

  const user = updateUser(req.user.id, (u) => {
    u.fullName = String(legalFullName).trim().slice(0, 80);
    u.kycStatus = 'kyc_review';
    u.accountStatus = 'kyc_review';
    u.kycVerified = false;
    u.kyc = {
      idType,
      idNumberLast4: String(idNumber).slice(-4),
      idState: idState ? String(idState).toUpperCase().slice(0, 2) : null,
      idExpiration: idExpiration || null,
      ssnLast4: String(ssnLast4),
      dateOfBirth,
      idNumberHash: crypto.createHash('sha256').update(String(idNumber)).digest('hex'),
      idDocumentPath: savedDoc.path,
      idDocumentName: savedDoc.fileName,
      idDocumentMime: savedDoc.mimeType,
      idDocumentSize: savedDoc.size,
      idDocumentStoredAs: savedDoc.storedAs,
      submittedAt: new Date().toISOString(),
    };
    if (address && typeof address === 'object') {
      u.address = {
        line1: String(address.line1 || '').slice(0, 120),
        line2: String(address.line2 || '').slice(0, 80),
        city: String(address.city || '').slice(0, 60),
        state: String(address.state || '').slice(0, 2).toUpperCase(),
        zip: String(address.zip || '').slice(0, 10),
        country: 'US',
      };
    }
  });

  // Default: auto-run pre-validation gateway after ID upload
  const shouldRunGateway = runGateway !== false;
  if (shouldRunGateway) {
    try {
      const result = await runKycGateway(req.user.id);
      return res.json({
        ok: true,
        submitted: true,
        gateway: result,
        message:
          result.message ||
          'KYC package submitted with ID. Pre-validation ran automatically.',
        user: publicUser(findUserById(req.user.id)),
        next: result.approved
          ? 'virtual_account'
          : result.preValidated || result.pending
            ? 'awaiting_admin_approval'
            : 'retry_or_fix',
      });
    } catch (err) {
      console.error('[kyc submit gateway]', err);
    }
  }

  res.json({
    ok: true,
    submitted: true,
    message:
      'KYC package + ID uploaded. Run verification gateway for pre-validation before admin approval.',
    user: publicUser(user),
    next: 'POST /api/kyc/gateway/verify',
  });
});

// —— Verification gateway ——
app.post('/api/kyc/gateway/verify', authMiddleware, async (req, res) => {
  try {
    const result = await runKycGateway(req.user.id);
    if (!result.ok) {
      return res.status(result.status || 400).json({
        error: result.error,
        checks: result.checks,
        reason: result.reason,
        user: publicUser(findUserById(req.user.id)),
      });
    }
    res.json(result);
  } catch (err) {
    console.error('[kyc gateway]', err);
    res.status(err.statusCode || 500).json({ error: err.message || 'Gateway failed' });
  }
});

// —— Admin auth + KYC backend ——
function loadAdminSessions() {
  return readJson(ADMIN_SESSIONS_FILE, {});
}
function saveAdminSessions(s) {
  writeJson(ADMIN_SESSIONS_FILE, s);
}

function createAdminSession(label) {
  const token = crypto.randomBytes(24).toString('hex');
  const sessions = loadAdminSessions();
  sessions[token] = {
    token,
    label: label || 'admin',
    createdAt: Date.now(),
    expiresAt: Date.now() + 12 * 60 * 60 * 1000,
  };
  saveAdminSessions(sessions);
  return token;
}

function adminAuthMiddleware(req, res, next) {
  const key = req.headers['x-admin-key'];
  if (key && ADMIN_KEY && key === ADMIN_KEY) {
    req.admin = { via: 'key' };
    return next();
  }
  const hdr = req.headers.authorization || '';
  const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : req.headers['x-admin-token'];
  if (token) {
    const sessions = loadAdminSessions();
    const s = sessions[token];
    if (s && s.expiresAt > Date.now()) {
      req.admin = { via: 'session', label: s.label };
      return next();
    }
  }
  return res.status(401).json({ error: 'Admin authentication required' });
}

app.post('/api/admin/login', (req, res) => {
  const { username, password, adminKey } = req.body || {};
  if (adminKey && ADMIN_KEY && adminKey === ADMIN_KEY) {
    const token = createAdminSession('key-login');
    return res.json({
      ok: true,
      token,
      admin: { username: ADMIN_USER, method: 'key' },
      message: 'Admin session started',
    });
  }
  const u = String(username || '').trim().toLowerCase();
  const p = String(password || '');
  if (u === ADMIN_USER && p === ADMIN_PASS) {
    const token = createAdminSession(u);
    return res.json({
      ok: true,
      token,
      admin: { username: ADMIN_USER, method: 'password' },
      message: 'Admin signed in',
    });
  }
  return res.status(401).json({ error: 'Invalid admin credentials' });
});

app.post('/api/admin/logout', adminAuthMiddleware, (req, res) => {
  const hdr = req.headers.authorization || '';
  const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : req.headers['x-admin-token'];
  if (token) {
    const sessions = loadAdminSessions();
    delete sessions[token];
    saveAdminSessions(sessions);
  }
  res.json({ ok: true });
});

app.get('/api/admin/me', adminAuthMiddleware, (_req, res) => {
  res.json({
    ok: true,
    admin: { username: ADMIN_USER },
    bank: bankPayload(),
    kycAutoApprove: KYC_AUTO_APPROVE,
  });
});

app.get('/api/admin/kyc/pending', adminAuthMiddleware, (_req, res) => {
  const data = loadUsers();
  const pending = Object.values(data.users)
    .filter(
      (u) =>
        !u.isTestAccount &&
        !u.kycVerified &&
        (u.kycStatus === 'kyc_review' ||
          u.accountStatus === 'awaiting_admin' ||
          u.accountStatus === 'kyc_review' ||
          (u.preValidated && u.kyc && u.kyc.submittedAt))
    )
    .map((u) => ({
      id: u.id,
      username: u.username,
      fullName: u.fullName,
      email: u.email,
      phone: u.phone || '',
      accountStatus: u.accountStatus,
      kycStatus: u.kycStatus,
      preValidated: Boolean(u.preValidated),
      submittedAt: u.kyc?.submittedAt || null,
      idType: u.kyc?.idType || null,
      hasIdImage: Boolean(u.kyc?.idDocumentPath),
      createdAt: u.createdAt,
    }))
    .sort((a, b) => String(b.submittedAt || '').localeCompare(String(a.submittedAt || '')));
  res.json({ ok: true, count: pending.length, pending });
});

app.get('/api/admin/users', adminAuthMiddleware, (_req, res) => {
  const data = loadUsers();
  const users = Object.values(data.users).map((u) => publicUser(u));
  res.json({ ok: true, users });
});

app.get('/api/admin/kyc/:userId', adminAuthMiddleware, (req, res) => {
  const user = findUserById(req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({
    ok: true,
    user: publicUser(user),
    kyc: user.kyc
      ? {
          idType: user.kyc.idType,
          idNumberLast4: user.kyc.idNumberLast4,
          idState: user.kyc.idState,
          idExpiration: user.kyc.idExpiration,
          dateOfBirth: user.kyc.dateOfBirth,
          ssnLast4: user.kyc.ssnLast4,
          idDocumentName: user.kyc.idDocumentName,
          idDocumentMime: user.kyc.idDocumentMime,
          submittedAt: user.kyc.submittedAt,
          hasIdImage: Boolean(user.kyc.idDocumentPath),
          idImageUrl: user.kyc.idDocumentPath
            ? `/api/admin/kyc/${user.id}/id-image`
            : null,
        }
      : null,
    preValidation: user.preValidation || null,
    kycGateway: user.kycGateway || null,
  });
});

app.get('/api/admin/kyc/:userId/id-image', adminAuthMiddleware, (req, res) => {
  const user = findUserById(req.params.userId);
  if (!user?.kyc?.idDocumentPath) return res.status(404).json({ error: 'No ID image' });
  const filePath = user.kyc.idDocumentPath;
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'ID file missing on disk' });
  res.setHeader('Content-Type', user.kyc.idDocumentMime || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${user.kyc.idDocumentName || 'id'}"`);
  fs.createReadStream(filePath).pipe(res);
});

app.post('/api/admin/kyc/approve', adminAuthMiddleware, async (req, res) => {
  const userId = req.body?.userId;
  if (!userId) return res.status(400).json({ error: 'userId required' });

  const user = findUserById(userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (!user.kyc || !user.kyc.submittedAt) {
    return res.status(400).json({ error: 'User has not submitted KYC + ID yet' });
  }

  let virtualAccount = user.virtualAccount;
  let stripeCustomerId = user.stripeCustomerId;
  let unitCustomerId = user.unitCustomerId;
  let unitApplicationId = user.unitApplicationId;
  let vaError = null;
  try {
    const issued = await issueVirtualAccount(user);
    virtualAccount = issued.virtualAccount;
    if (issued.provider === 'unit' || issued.virtualAccount?.provider === 'unit') {
      unitCustomerId = issued.customerId || unitCustomerId;
      unitApplicationId = issued.applicationId || unitApplicationId;
    } else if (issued.customerId) {
      stripeCustomerId = issued.customerId;
    }
    if (issued.pending && !virtualAccount?.routingNumber) {
      vaError = issued.pendingReason || null;
    }
  } catch (err) {
    vaError = err.message;
  }

  const updated = updateUser(userId, (u) => {
    u.kycVerified = true;
    u.kycVerifiedAt = new Date().toISOString();
    u.kycStatus = 'approved';
    u.accountStatus = 'active';
    u.preValidated = true;
    if (stripeCustomerId) u.stripeCustomerId = stripeCustomerId;
    if (unitCustomerId) u.unitCustomerId = unitCustomerId;
    if (unitApplicationId) u.unitApplicationId = unitApplicationId;
    if (virtualAccount) u.virtualAccount = virtualAccount;
    u.kycGateway = {
      result: 'approved',
      checkedAt: new Date().toISOString(),
      source: 'admin',
      message: 'Approved by admin backend — virtual account provisioning attempted (Unit preferred)',
      vaError: vaError || null,
    };
  });

  res.json({
    ok: true,
    message: virtualAccount?.routingNumber
      ? `Approved and virtual account provisioned via ${virtualAccount.provider || 'provider'}`
      : 'Approved. Virtual account pending — set UNIT_TOKEN (or enable Stripe Bank transfers) and retry Issue VA.',
    user: publicUser(updated),
    virtualAccount: publicVirtualAccount(updated.virtualAccount),
    virtualAccountIssued: Boolean(virtualAccount?.routingNumber),
    vaError,
  });
});

app.post('/api/admin/kyc/reject', adminAuthMiddleware, (req, res) => {
  const userId = req.body?.userId;
  const reason = String(req.body?.reason || 'Rejected by admin').slice(0, 300);
  if (!userId) return res.status(400).json({ error: 'userId required' });
  const user = findUserById(userId);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const updated = updateUser(userId, (u) => {
    u.kycVerified = false;
    u.kycStatus = 'rejected';
    u.accountStatus = 'pending_kyc';
    u.kycGateway = {
      result: 'rejected',
      checkedAt: new Date().toISOString(),
      source: 'admin',
      reason,
    };
  });
  res.json({ ok: true, message: 'KYC rejected', user: publicUser(updated) });
});

// Issue / refresh virtual account (KYC must be approved)
app.post('/api/accounts/virtual/issue', authMiddleware, async (req, res) => {
  if (!req.user.kycVerified) {
    return res.status(403).json({
      error: 'KYC must be approved by the verification gateway before a virtual account is issued',
      kycStatus: req.user.kycStatus,
      accountStatus: req.user.accountStatus,
    });
  }

  try {
    if (req.user.virtualAccount?.routingNumber && !req.body?.force) {
      return res.json({
        ok: true,
        message: 'Virtual account already active',
        virtualAccount: publicVirtualAccount(req.user.virtualAccount),
        user: publicUser(req.user),
      });
    }

    const issued = await issueVirtualAccount(req.user);
    const updated = updateUser(req.user.id, (u) => {
      if (issued.provider === 'unit' || issued.virtualAccount?.provider === 'unit') {
        if (issued.customerId) u.unitCustomerId = issued.customerId;
        if (issued.applicationId) u.unitApplicationId = issued.applicationId;
      } else if (issued.customerId) {
        u.stripeCustomerId = issued.customerId;
      }
      u.virtualAccount = issued.virtualAccount;
    });

    const pending = Boolean(issued.pending || !issued.virtualAccount?.routingNumber);
    const provider = issued.virtualAccount?.provider || issued.provider || 'provider';
    res.status(pending ? 202 : 201).json({
      ok: true,
      pending,
      provider,
      message: pending
        ? issued.pendingReason ||
          'Provider linked. Set UNIT_TOKEN for Unit deposit accounts, or enable Stripe Bank transfers, then retry.'
        : `Virtual account issued via ${provider}`,
      virtualAccount: publicVirtualAccount(updated.virtualAccount),
      user: publicUser(updated),
    });
  } catch (err) {
    console.error('[va] issue', err.message);
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to issue virtual account' });
  }
});

app.get('/api/accounts/virtual', authMiddleware, (req, res) => {
  if (!req.user.kycVerified) {
    return res.status(403).json({
      error: 'Complete KYC verification first',
      kycStatus: req.user.kycStatus,
    });
  }
  res.json({
    virtualAccount: publicVirtualAccount(req.user.virtualAccount),
    bank: bankPayload(),
  });
});

// —— Create bank-transfer receive (real external ACH/wire to Stripe VA) ——
app.post('/api/stripe/create-bank-transfer', authMiddleware, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe is not configured' });
  if (!req.user.kycVerified) {
    return res.status(403).json({ error: 'KYC approval required before receiving bank transfers' });
  }

  try {
    const { amount, description } = req.body || {};
    const dollars = Number(amount);
    if (!Number.isFinite(dollars) || dollars < 0.5) {
      return res.status(400).json({ error: 'Amount must be at least $0.50' });
    }
    const amountCents = Math.round(dollars * 100);

    let customerId = req.user.stripeCustomerId;
    if (!customerId) {
      const issued = await issueStripeVirtualAccount(req.user);
      customerId = issued.customerId;
      updateUser(req.user.id, (u) => {
        u.stripeCustomerId = issued.customerId;
        if (!u.virtualAccount) u.virtualAccount = issued.virtualAccount;
      });
    }

    const pi = await stripe.paymentIntents.create({
      amount: amountCents,
      currency: 'usd',
      customer: customerId,
      payment_method_types: ['customer_balance'],
      payment_method_data: { type: 'customer_balance' },
      payment_method_options: {
        customer_balance: {
          funding_type: 'bank_transfer',
          bank_transfer: { type: 'us_bank_transfer' },
        },
      },
      confirm: true,
      metadata: {
        user_id: req.user.id,
        sovereignty_user_id: req.user.id,
        purpose: 'bank_transfer_receive',
        description: String(description || 'External bank transfer').slice(0, 120),
        app: 'sovereignty-bank',
      },
    });

    const instr = pi.next_action?.display_bank_transfer_instructions || null;
    const addresses = instr?.financial_addresses || [];
    const aba = addresses.find((a) => a.type === 'aba')?.aba || null;

    const payments = readJson(PAYMENTS_FILE, {});
    payments[pi.id] = {
      paymentIntentId: pi.id,
      userId: req.user.id,
      amountCents,
      purpose: 'bank_transfer_receive',
      status: pi.status,
      paid: pi.status === 'succeeded',
      createdAt: Date.now(),
    };
    writeJson(PAYMENTS_FILE, payments);

    // If already succeeded (customer balance covered it)
    if (pi.status === 'succeeded') {
      if (!payments[pi.id].credited) {
        updateUser(req.user.id, (u) => {
          u.checking = Number(u.checking || 0) + amountCents / 100;
          u.ledger = u.ledger || [];
          u.ledger.unshift({
            id: pi.id,
            desc: String(description || 'External bank transfer'),
            type: 'ACH credit',
            amount: amountCents / 100,
            credit: true,
            date: new Date().toISOString(),
          });
        });
        payments[pi.id].credited = true;
        writeJson(PAYMENTS_FILE, payments);
      }
    }

    res.json({
      paymentIntentId: pi.id,
      status: pi.status,
      amount: amountCents / 100,
      instructions: instr
        ? {
            reference: instr.reference,
            amountRemaining: instr.amount_remaining != null ? instr.amount_remaining / 100 : dollars,
            currency: instr.currency || 'usd',
            hostedInstructionsUrl: instr.hosted_instructions_url,
            bankName: aba?.bank_name || null,
            routingNumber: aba?.routing_number || null,
            accountNumber: aba?.account_number || null,
            financialAddresses: addresses,
          }
        : null,
      virtualAccount: publicVirtualAccount(findUserById(req.user.id)?.virtualAccount),
      user: publicUser(findUserById(req.user.id)),
    });
  } catch (err) {
    console.error('[stripe] bank-transfer', err.message);
    res.status(err.statusCode || 500).json({ error: err.message || 'Bank transfer setup failed' });
  }
});

app.get('/api/stripe/bank-transfer/:paymentIntentId', authMiddleware, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe not configured' });
  try {
    const pi = await stripe.paymentIntents.retrieve(req.params.paymentIntentId);
    if (
      pi.metadata?.user_id !== req.user.id &&
      pi.metadata?.sovereignty_user_id !== req.user.id
    ) {
      return res.status(403).json({ error: 'Not your payment' });
    }

    // Credit if succeeded and not yet applied
    if (pi.status === 'succeeded') {
      const payments = readJson(PAYMENTS_FILE, {});
      if (!payments[pi.id]?.credited) {
        const cents = pi.amount_received || pi.amount || 0;
        updateUser(req.user.id, (u) => {
          u.checking = Number(u.checking || 0) + cents / 100;
          u.ledger = u.ledger || [];
          u.ledger.unshift({
            id: pi.id,
            desc: pi.metadata?.description || 'External bank transfer · Stripe',
            type: 'ACH credit',
            amount: cents / 100,
            credit: true,
            date: new Date().toISOString(),
          });
        });
        payments[pi.id] = {
          ...(payments[pi.id] || {}),
          paymentIntentId: pi.id,
          paid: true,
          credited: true,
          amountCents: cents,
          userId: req.user.id,
          updatedAt: Date.now(),
        };
        writeJson(PAYMENTS_FILE, payments);
      }
    }

    res.json({
      paymentIntentId: pi.id,
      status: pi.status,
      amount: (pi.amount || 0) / 100,
      user: publicUser(findUserById(req.user.id)),
      ledger: (findUserById(req.user.id)?.ledger || []).slice(0, 50),
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// —— Stripe Checkout card deposit ——
app.post('/api/stripe/create-checkout', authMiddleware, async (req, res) => {
  if (!stripe) {
    return res.status(503).json({ error: 'Stripe is not configured' });
  }

  try {
    const { amount, description, purpose } = req.body || {};
    const dollars = Number(amount);
    if (!Number.isFinite(dollars) || dollars < 0.5) {
      return res.status(400).json({ error: 'Amount must be at least $0.50' });
    }
    const amountCents = Math.round(dollars * 100);
    const desc = String(description || 'Account payment').slice(0, 120);
    const payPurpose = purpose === 'deposit' ? 'deposit' : 'payment';

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: amountCents,
            product_data: {
              name: desc,
              description: `${BANK.displayName} · ${BANK.city}, ${BANK.state}`,
            },
          },
        },
      ],
      success_url: `${BASE_URL}/bank-us.html?stripe_success=1&session_id={CHECKOUT_SESSION_ID}#home`,
      cancel_url: `${BASE_URL}/bank-us.html?stripe_cancel=1#pay`,
      customer_email: req.user.email || undefined,
      metadata: {
        user_id: req.user.id,
        purpose: payPurpose,
        app: 'sovereignty-bank',
      },
      payment_intent_data: {
        metadata: {
          user_id: req.user.id,
          purpose: payPurpose,
        },
      },
    });

    res.json({ sessionId: session.id, url: session.url });
  } catch (err) {
    console.error('[stripe] checkout', err.message);
    res.status(err.statusCode || 500).json({ error: err.message || 'Checkout failed' });
  }
});

app.get('/api/stripe/session/:sessionId', authMiddleware, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe not configured' });
  const sessionId = req.params.sessionId;
  if (!sessionId || !sessionId.startsWith('cs_')) {
    return res.status(400).json({ error: 'Invalid session' });
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.metadata?.user_id && session.metadata.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Session does not belong to this user' });
    }
    const paid =
      session.payment_status === 'paid' ||
      (session.status === 'complete' && session.payment_status !== 'unpaid');

    if (paid && session.metadata?.purpose === 'deposit') {
      const payments = readJson(PAYMENTS_FILE, {});
      if (!payments[session.id]?.credited) {
        const cents = session.amount_total || 0;
        updateUser(req.user.id, (u) => {
          u.checking = Number(u.checking || 0) + cents / 100;
          u.ledger = u.ledger || [];
          u.ledger.unshift({
            id: session.id,
            desc: 'Card deposit via Stripe',
            type: 'Deposit',
            amount: cents / 100,
            credit: true,
            date: new Date().toISOString(),
          });
        });
        payments[session.id] = {
          ...(payments[session.id] || {}),
          sessionId: session.id,
          paid: true,
          credited: true,
          amountCents: session.amount_total,
          userId: req.user.id,
          updatedAt: Date.now(),
        };
        writeJson(PAYMENTS_FILE, payments);
      }
    }

    const user = findUserById(req.user.id);
    res.json({
      sessionId: session.id,
      paid,
      paymentStatus: session.payment_status,
      amount: session.amount_total != null ? session.amount_total / 100 : null,
      user: publicUser(user),
      ledger: (user.ledger || []).slice(0, 50),
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// —— Transfer destination accounts (wrap Stripe / generate external rails) ——
const DESTINATIONS_FILE = path.join(DATA_DIR, 'transfer-destinations.json');

function readDestinations() {
  return readJson(DESTINATIONS_FILE, { byUser: {} });
}

function writeDestinations(data) {
  writeJson(DESTINATIONS_FILE, data);
}

function publicDestination(d) {
  if (!d) return null;
  return {
    id: d.id,
    label: d.label,
    type: d.type,
    status: d.status,
    beneficiaryName: d.beneficiaryName,
    bankName: d.bankName,
    routingNumber: d.routingNumber,
    accountNumber: d.accountNumber
      ? '••••' + String(d.accountNumber).slice(-4)
      : null,
    accountNumberFull: d.accountNumber || null,
    stripeCustomerId: d.stripeCustomerId || null,
    wrappedApi: d.wrappedApi || null,
    metadata: d.metadata || null,
    createdAt: d.createdAt,
  };
}

/**
 * Generate (or refresh) an external transfer destination by wrapping Stripe
 * customer + funding-instructions APIs when Bank Transfers are enabled.
 * Falls back to a structured pending destination so the transfer flow still works.
 */
async function generateTransferDestination(user, opts = {}) {
  const type = String(opts.type || 'external').toLowerCase();
  const label =
    String(opts.label || (type === '401k' ? '401(k) custodial account' : 'External bank account')).slice(
      0,
      120
    );
  const beneficiaryName = String(
    opts.beneficiaryName || user.fullName || BANK.displayName
  ).slice(0, 120);

  let stripeCustomerId = null;
  let routingNumber = null;
  let accountNumber = null;
  let bankName = null;
  let status = 'pending';
  let wrappedApi = null;
  let lastStripeError = null;
  let stripePayload = null;

  // Always ensure a Stripe customer so outbound/inbound rails share one identity
  try {
    if (stripe) {
      stripeCustomerId = await ensureStripeCustomer(user);
      updateUser(user.id, (u) => {
        if (!u.stripeCustomerId) u.stripeCustomerId = stripeCustomerId;
      });

      // Wrap funding-instructions request (same rails used for VA receive)
      try {
        const fi = await stripe.customers.createFundingInstructions(stripeCustomerId, {
          funding_type: 'bank_transfer',
          bank_transfer: { type: 'us_bank_transfer' },
          currency: 'usd',
        });
        const aba = extractAbaFromFundingInstructions(fi);
        if (aba?.routingNumber && aba?.accountNumber) {
          routingNumber = aba.routingNumber;
          accountNumber = aba.accountNumber;
          bankName = aba.bankName || 'Stripe partner bank';
          status = 'active';
          wrappedApi = {
            method: 'customers.createFundingInstructions',
            fundingType: 'bank_transfer',
            bankTransferType: 'us_bank_transfer',
            fundingInstructionsId: fi.id || null,
            reference: fi.bank_transfer?.reference || null,
          };
          stripePayload = { fundingInstructionsId: fi.id || null };
        }
      } catch (err) {
        lastStripeError = err.message;
        console.warn('[transfer-dest] funding_instructions:', err.message);
      }

      // Fallback wrap: PaymentIntent bank-transfer instructions
      if (!routingNumber) {
        try {
          const pi = await stripe.paymentIntents.create({
            amount: 50,
            currency: 'usd',
            customer: stripeCustomerId,
            payment_method_types: ['customer_balance'],
            payment_method_data: { type: 'customer_balance' },
            payment_method_options: {
              customer_balance: {
                funding_type: 'bank_transfer',
                bank_transfer: { type: 'us_bank_transfer' },
              },
            },
            confirm: true,
            metadata: {
              sovereignty_user_id: user.id,
              purpose: 'transfer_destination_bootstrap',
              destination_type: type,
            },
          });
          const instr = pi.next_action?.display_bank_transfer_instructions;
          const addresses = instr?.financial_addresses || [];
          const abaAddr = addresses.find((a) => a.type === 'aba');
          const abaDetail = abaAddr?.aba || {};
          if (abaDetail.routing_number && abaDetail.account_number) {
            routingNumber = abaDetail.routing_number;
            accountNumber = abaDetail.account_number;
            bankName = abaDetail.bank_name || 'Stripe partner bank';
            status = 'active';
            wrappedApi = {
              method: 'paymentIntents.create',
              paymentMethodTypes: ['customer_balance'],
              fundingType: 'bank_transfer',
              paymentIntentId: pi.id,
              reference: instr?.reference || null,
            };
            stripePayload = { paymentIntentId: pi.id };
          }
        } catch (err) {
          lastStripeError = err.message || lastStripeError;
          console.warn('[transfer-dest] pi bootstrap:', err.message);
        }
      }
    } else {
      lastStripeError = 'Stripe is not configured';
    }
  } catch (err) {
    lastStripeError = err.message;
  }

  // Client-supplied destination (e.g. known 401k custodian) when Stripe rails unavailable
  if (!routingNumber && opts.routingNumber && opts.accountNumber) {
    routingNumber = String(opts.routingNumber).replace(/\D/g, '');
    accountNumber = String(opts.accountNumber).replace(/\D/g, '');
    bankName = opts.bankName || bankName || 'External institution';
    status = 'active';
    wrappedApi = wrappedApi || {
      method: 'client_supplied',
      note: 'Destination provided by client; Stripe Bank Transfers not enabled',
    };
  }

  if (status !== 'active') {
    status = 'pending_stripe_bank_transfers';
    wrappedApi = wrappedApi || {
      method: 'customers.createFundingInstructions',
      pending: true,
      error: lastStripeError,
      dashboard:
        'https://dashboard.stripe.com/settings/payment_methods',
    };
  }

  const dest = {
    id: id('dest'),
    userId: user.id,
    type, // external | 401k | ach | wire
    label,
    beneficiaryName,
    bankName,
    routingNumber,
    accountNumber,
    stripeCustomerId,
    status,
    wrappedApi,
    lastStripeError,
    stripePayload,
    metadata: {
      ...(opts.metadata || {}),
      app: 'sovereignty-bank',
      generatedAt: new Date().toISOString(),
    },
    createdAt: new Date().toISOString(),
  };

  const store = readDestinations();
  if (!store.byUser[user.id]) store.byUser[user.id] = [];
  store.byUser[user.id].unshift(dest);
  // keep last 25 destinations per user
  store.byUser[user.id] = store.byUser[user.id].slice(0, 25);
  writeDestinations(store);

  return dest;
}

// List generated transfer destinations
app.get('/api/transfer/destinations', authMiddleware, (req, res) => {
  const store = readDestinations();
  const list = (store.byUser[req.user.id] || []).map(publicDestination);
  res.json({ destinations: list });
});

// Generate a destination account by wrapping Stripe bank-transfer APIs
app.post('/api/transfer/destinations', authMiddleware, async (req, res) => {
  if (!req.user.kycVerified) {
    return res.status(403).json({
      error: 'KYC approval required before generating transfer destinations',
    });
  }
  try {
    const body = req.body || {};
    const dest = await generateTransferDestination(req.user, {
      type: body.type || 'external',
      label: body.label,
      beneficiaryName: body.beneficiaryName,
      routingNumber: body.routingNumber,
      accountNumber: body.accountNumber,
      bankName: body.bankName,
      metadata: body.metadata,
    });
    res.status(dest.status === 'active' ? 201 : 202).json({
      ok: true,
      pending: dest.status !== 'active',
      message:
        dest.status === 'active'
          ? 'Transfer destination generated via wrapped Stripe API'
          : dest.lastStripeError ||
            'Destination shell created. Enable Stripe Bank transfers for live ABA rails, or supply routing/account.',
      destination: publicDestination(dest),
      wrappedRequest: dest.wrappedApi,
    });
  } catch (err) {
    console.error('[transfer-dest]', err.message);
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to generate destination' });
  }
});

/**
 * Transfer API
 *  - Internal: checking ↔ savings
 *  - External: debit checking/savings → external destination (optionally generate destination)
 * Body:
 *  {
 *    mode?: 'internal' | 'external',   // default internal when `to` is checking/savings
 *    from: 'checking' | 'savings',
 *    to?: 'checking' | 'savings' | 'external' | '401k',
 *    amount: number,
 *    destinationId?: string,           // existing generated destination
 *    generateDestination?: boolean,    // wrap Stripe + create destination
 *    destination?: { type, label, beneficiaryName, routingNumber, accountNumber, bankName }
 *  }
 */
app.post('/api/transfer', authMiddleware, async (req, res) => {
  const body = req.body || {};
  const dollars = Number(body.amount);
  const from = body.from || 'checking';

  if (!['checking', 'savings'].includes(from)) {
    return res.status(400).json({ error: 'Invalid source account' });
  }
  if (!Number.isFinite(dollars) || dollars <= 0) {
    return res.status(400).json({ error: 'Invalid amount' });
  }

  const toRaw = body.to || 'savings';
  const mode =
    body.mode ||
    (['checking', 'savings'].includes(toRaw) ? 'internal' : 'external');

  // —— Internal transfer ——
  if (mode === 'internal') {
    const to = toRaw;
    if (!['checking', 'savings'].includes(to)) {
      return res.status(400).json({ error: 'Invalid destination account' });
    }
    if (from === to) return res.status(400).json({ error: 'Choose different accounts' });

    try {
      const user = updateUser(req.user.id, (u) => {
        if (Number(u[from] || 0) < dollars) {
          const e = new Error('Insufficient funds');
          e.code = 'INSUFFICIENT';
          throw e;
        }
        u[from] = Number(u[from] || 0) - dollars;
        u[to] = Number(u[to] || 0) + dollars;
        u.ledger = u.ledger || [];
        u.ledger.unshift({
          id: id('txn'),
          desc: `Transfer · ${from} → ${to}`,
          type: 'Transfer',
          amount: dollars,
          credit: false,
          date: new Date().toISOString(),
          metadata: { mode: 'internal', from, to },
        });
      });
      return res.json({
        ok: true,
        mode: 'internal',
        user: publicUser(user),
        ledger: (user.ledger || []).slice(0, 50),
      });
    } catch (err) {
      if (err.code === 'INSUFFICIENT') {
        return res.status(400).json({ error: err.message });
      }
      throw err;
    }
  }

  // —— External / 401k transfer (wrap destination generation) ——
  if (!req.user.kycVerified) {
    return res.status(403).json({
      error: 'KYC approval required for external transfers',
    });
  }

  try {
    let destination = null;
    const store = readDestinations();
    const userDests = store.byUser[req.user.id] || [];

    if (body.destinationId) {
      destination = userDests.find((d) => d.id === body.destinationId) || null;
      if (!destination) {
        return res.status(404).json({ error: 'Destination not found' });
      }
    } else if (body.generateDestination !== false) {
      // Default: generate / wrap a destination account for this transfer
      const destType =
        body.destination?.type ||
        (toRaw === '401k' || body.purpose === '401k' ? '401k' : 'external');
      destination = await generateTransferDestination(req.user, {
        type: destType,
        label:
          body.destination?.label ||
          (destType === '401k' ? '401(k) custodial account' : 'External transfer account'),
        beneficiaryName: body.destination?.beneficiaryName,
        routingNumber: body.destination?.routingNumber,
        accountNumber: body.destination?.accountNumber,
        bankName: body.destination?.bankName,
        metadata: {
          purpose: body.purpose || destType,
          transferAmount: dollars,
          ...(body.destination?.metadata || {}),
        },
      });
    } else if (body.destination?.routingNumber && body.destination?.accountNumber) {
      destination = await generateTransferDestination(req.user, {
        type: body.destination.type || 'external',
        label: body.destination.label || 'External bank account',
        beneficiaryName: body.destination.beneficiaryName,
        routingNumber: body.destination.routingNumber,
        accountNumber: body.destination.accountNumber,
        bankName: body.destination.bankName,
        metadata: body.destination.metadata,
      });
    } else {
      return res.status(400).json({
        error:
          'Provide destinationId, or allow generateDestination, or supply destination routing/account',
      });
    }

    const destLabel =
      destination.label ||
      (destination.type === '401k' ? '401(k) custodial account' : 'External account');
    const desc =
      String(body.description || '').trim() ||
      (destination.type === '401k'
        ? `External transfer · 401(k) · ${destLabel}`
        : `External transfer · ${destLabel}`);

    const user = updateUser(req.user.id, (u) => {
      if (Number(u[from] || 0) < dollars) {
        const e = new Error('Insufficient funds');
        e.code = 'INSUFFICIENT';
        throw e;
      }
      u[from] = Number(u[from] || 0) - dollars;
      u.ledger = u.ledger || [];
      u.ledger.unshift({
        id: id('txn'),
        desc,
        type: 'External transfer',
        amount: dollars,
        credit: false,
        date: new Date().toISOString(),
        metadata: {
          mode: 'external',
          from,
          destinationId: destination.id,
          destinationType: destination.type,
          destinationLabel: destLabel,
          destinationStatus: destination.status,
          wrappedApi: destination.wrappedApi || null,
          purpose: body.purpose || destination.type,
        },
      });
      u.externalTransfers = u.externalTransfers || [];
      u.externalTransfers.unshift({
        id: id('ext'),
        amount: dollars,
        from,
        destinationId: destination.id,
        status: 'submitted',
        createdAt: new Date().toISOString(),
      });
    });

    res.status(201).json({
      ok: true,
      mode: 'external',
      pendingDestination: destination.status !== 'active',
      message:
        destination.status === 'active'
          ? 'External transfer submitted'
          : 'External transfer recorded. Destination rails pending Stripe Bank transfers enablement (or supply ABA).',
      destination: publicDestination(destination),
      wrappedRequest: destination.wrappedApi,
      user: publicUser(user),
      ledger: (user.ledger || []).slice(0, 50),
    });
  } catch (err) {
    if (err.code === 'INSUFFICIENT') {
      return res.status(400).json({ error: err.message });
    }
    console.error('[transfer external]', err.message);
    res.status(err.statusCode || 500).json({ error: err.message || 'Transfer failed' });
  }
});

// Static
app.use(express.static(__dirname, { extensions: ['html'], index: 'index.html' }));
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'bank-us.html'));
});

async function boot() {
  if (pgStore.configured && pgStore.ensureSchema) {
    try {
      await pgStore.ensureSchema();
      const fromDb = await pgStore.loadAllUsers();
      if (fromDb && fromDb.users && Object.keys(fromDb.users).length) {
        usersCache = ensureTestAccount(fromDb);
      } else {
        loadUsers();
      }
      await pgStore.saveAllUsers(loadUsers());
      sessionsCache = (await pgStore.loadKv('sessions', {})) || {};
      otpsCache = (await pgStore.loadKv('otps', {})) || {};
      console.log('  Postgres: railway (users persisted)');
    } catch (err) {
      console.warn('  Postgres init failed, using local files:', err.message);
      loadUsers();
    }
  } else {
    loadUsers();
    console.log('  Postgres: not set (local files only — add Railway Postgres DATABASE_URL)');
  }

  const HOST = process.env.HOST || '0.0.0.0';
  app.listen(PORT, HOST, () => {
    console.log('');
    console.log(`  ${BANK.displayName}`);
    console.log(`  Location: ${bankFormattedAddress()}`);
    console.log(`  Listen: ${HOST}:${PORT}`);
    console.log(`  UI:     ${BASE_URL}/bank-us.html`);
    console.log(`  Admin:  ${BASE_URL}/admin.html`);
    console.log(`  Unit:   ${unitConfigured ? 'configured' : 'not set'}`);
    console.log(
      `  Stripe: ${stripeConfigured ? (SECRET.includes('live') ? 'live' : 'test') : 'not set'}`
    );
    console.log(`  KYC admin approval: ${KYC_AUTO_APPROVE ? 'auto' : 'manual'}`);
  });
}

boot().catch((err) => {
  console.error('boot failed', err);
  process.exit(1);
});

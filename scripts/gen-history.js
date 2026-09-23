/**
 * Sovereignty Bank — MVP test ledger generator
 *
 * Storyline:
 *  - Pre–Jun 4 2026: $3,700 credit + $3,700 debit activity (balanced ops)
 *  - Jun 4 2026: $800,000 inbound capital deposit
 *  - Jun 4 → near-today: disburse the $800k across operating outflows
 *  - Final ~$14,000: external transfer → 401(k) custodian
 *  - Service-provider bills carry prepaid plan metadata
 */
const fs = require('fs');
const path = require('path');

const TODAY = new Date();
const TODAY_ISO = TODAY.toISOString().slice(0, 10);

const PRE_SPLIT = 3700;
const JUNE4_DEPOSIT = 800000;
const K401_TRANSFER = 14000; // residual of capital → 401(k) external transfer
const TO_DISBURSE = JUNE4_DEPOSIT - K401_TRANSFER; // 786000 spread across period

function fmt(iso) {
  const d = new Date(iso + 'T12:00:00');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function daysBetween(startIso, endIso) {
  const out = [];
  const cur = new Date(startIso + 'T12:00:00');
  const end = new Date(endIso + 'T12:00:00');
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

function amt(seed, min, max) {
  const x = Math.abs(Math.sin(seed * 12.9898) * 43758.5453);
  const f = x - Math.floor(x);
  return round2(min + f * (max - min));
}

const rows = [];

// —— Opening ——
rows.push({
  iso: '2026-01-02',
  desc: 'Opening balance · Sovereignty operating account',
  type: 'Credit',
  amount: 0,
  credit: true,
  metadata: { category: 'opening', plan: null },
});

// —— Pre–Jun 4: $3,700 deposit + $3,700 debit ——
const preCredits = [
  { iso: '2026-01-08', desc: 'ACH credit · client retainer A', amount: 900 },
  { iso: '2026-02-12', desc: 'ACH credit · client retainer B', amount: 850 },
  { iso: '2026-03-18', desc: 'Wire in · project milestone', amount: 1100 },
  { iso: '2026-04-22', desc: 'Card deposit · operating float', amount: 550 },
  { iso: '2026-05-28', desc: 'ACH credit · residual settlement', amount: 300 },
];
{
  const s = preCredits.reduce((a, r) => a + r.amount, 0);
  preCredits[preCredits.length - 1].amount = round2(
    preCredits[preCredits.length - 1].amount + (PRE_SPLIT - s)
  );
}
preCredits.forEach((r, i) => {
  rows.push({
    ...r,
    type: r.desc.startsWith('Wire')
      ? 'Wire credit'
      : r.desc.startsWith('Card')
        ? 'Card deposit'
        : 'ACH credit',
    credit: true,
    metadata: { category: 'pre_june4_inflow', plan: null, sequence: i + 1 },
  });
});

const preDebits = [
  {
    iso: '2026-01-15',
    desc: 'Cloud infrastructure · prepaid annual',
    type: 'Bill pay',
    amount: 720,
    metadata: {
      category: 'service_provider',
      plan: 'prepaid',
      billingPlan: 'prepaid_annual',
      provider: 'cloud_infra',
    },
  },
  {
    iso: '2026-01-28',
    desc: 'Security monitoring · prepaid annual',
    type: 'Bill pay',
    amount: 480,
    metadata: {
      category: 'service_provider',
      plan: 'prepaid',
      billingPlan: 'prepaid_annual',
      provider: 'security',
    },
  },
  {
    iso: '2026-02-10',
    desc: 'Internet & telecom · prepaid annual',
    type: 'Bill pay',
    amount: 540,
    metadata: {
      category: 'service_provider',
      plan: 'prepaid',
      billingPlan: 'prepaid_annual',
      provider: 'telecom',
    },
  },
  {
    iso: '2026-02-25',
    desc: 'Software suite · prepaid annual',
    type: 'Bill pay',
    amount: 390,
    metadata: {
      category: 'service_provider',
      plan: 'prepaid',
      billingPlan: 'prepaid_annual',
      provider: 'saas',
    },
  },
  {
    iso: '2026-03-12',
    desc: 'Insurance premium · commercial prepaid',
    type: 'ACH debit',
    amount: 620,
    metadata: {
      category: 'service_provider',
      plan: 'prepaid',
      billingPlan: 'prepaid_annual',
      provider: 'insurance',
    },
  },
  {
    iso: '2026-03-28',
    desc: 'Payroll · biweekly cycle',
    type: 'ACH debit',
    amount: 450,
    metadata: { category: 'payroll', plan: null },
  },
  {
    iso: '2026-04-14',
    desc: 'Vendor settlement · logistics',
    type: 'Wire',
    amount: 280,
    metadata: { category: 'vendor', plan: null },
  },
  {
    iso: '2026-05-06',
    desc: 'Legal retainers · prepaid engagement',
    type: 'ACH debit',
    amount: 220,
    metadata: {
      category: 'service_provider',
      plan: 'prepaid',
      billingPlan: 'prepaid_retainer',
      provider: 'legal',
    },
  },
];
{
  const s = preDebits.reduce((a, r) => a + r.amount, 0);
  preDebits[preDebits.length - 1].amount = round2(
    preDebits[preDebits.length - 1].amount + (PRE_SPLIT - s)
  );
}
preDebits.forEach((r) => {
  rows.push({
    iso: r.iso,
    desc: r.desc,
    type: r.type,
    amount: r.amount,
    credit: false,
    metadata: r.metadata,
  });
});

// —— Jun 4: $800k capital deposit ——
rows.push({
  iso: '2026-06-04',
  desc: 'Wire in · capital deposit / operating reserve',
  type: 'Wire credit',
  amount: JUNE4_DEPOSIT,
  credit: true,
  metadata: {
    category: 'capital_deposit',
    plan: null,
    forensic: 'primary_inflow',
    amountUsd: JUNE4_DEPOSIT,
  },
});

// —— Disburse $786k of the $800k from Jun 5 → day before 401(k) ——
// Leave the final $14k for 401(k) external transfer near today.
const postStart = '2026-06-05';
// 401(k) lands on the most recent business-ish day (today or yesterday if we need room)
const k401Iso = TODAY_ISO;
// Disbursement window ends the day before 401(k) so residual is exact
const disburseEnd = (() => {
  const d = new Date(k401Iso + 'T12:00:00');
  d.setDate(d.getDate() - 1);
  return d.toISOString().slice(0, 10);
})();
const postDays = daysBetween(postStart, disburseEnd);

const disbursementTemplates = [
  // [desc, type, weight, metadata]
  ['Payroll · biweekly cycle', 'ACH debit', 22, { category: 'payroll' }],
  ['Vendor settlement · capital deployment', 'Wire', 18, { category: 'vendor' }],
  ['Contractor 1099 payout', 'ACH debit', 10, { category: 'contractor' }],
  ['Escrow — facility expansion', 'Wire', 12, { category: 'escrow' }],
  ['Equipment & fleet upgrade', 'Debit', 8, { category: 'capex' }],
  ['Inventory restock', 'Wire', 8, { category: 'inventory' }],
  ['Cloud infrastructure · prepaid plan', 'Bill pay', 4, {
    category: 'service_provider',
    plan: 'prepaid',
    billingPlan: 'prepaid_monthly',
    provider: 'cloud_infra',
  }],
  ['Security monitoring · prepaid plan', 'Bill pay', 3, {
    category: 'service_provider',
    plan: 'prepaid',
    billingPlan: 'prepaid_monthly',
    provider: 'security',
  }],
  ['Telecom backbone · prepaid plan', 'Bill pay', 2, {
    category: 'service_provider',
    plan: 'prepaid',
    billingPlan: 'prepaid_monthly',
    provider: 'telecom',
  }],
  ['SaaS productivity suite · prepaid plan', 'Bill pay', 2, {
    category: 'service_provider',
    plan: 'prepaid',
    billingPlan: 'prepaid_monthly',
    provider: 'saas',
  }],
  ['Insurance premium · commercial prepaid', 'ACH debit', 3, {
    category: 'service_provider',
    plan: 'prepaid',
    billingPlan: 'prepaid_annual',
    provider: 'insurance',
  }],
  ['Legal & compliance retainers · prepaid', 'ACH debit', 3, {
    category: 'service_provider',
    plan: 'prepaid',
    billingPlan: 'prepaid_retainer',
    provider: 'legal',
  }],
  ['Marketing & media buy', 'Debit', 4, { category: 'marketing' }],
  ['Fuel & fleet ops', 'Debit', 2, { category: 'operating' }],
  ['Ground transport & logistics', 'Debit', 2, { category: 'operating' }],
  ['Office supplies & ops', 'Debit', 1, { category: 'operating' }],
  ['Wire & account service fee', 'Fee', 1, { category: 'fee' }],
];

// Build weighted slots across postDays (every 1–2 days for dense audit trail)
const slots = [];
let seed = 1;
for (let i = 0; i < postDays.length; i += 1) {
  // denser early after deposit, slightly sparser later
  if (i > 14 && i % 2 === 1) continue;
  const tpl = disbursementTemplates[seed % disbursementTemplates.length];
  slots.push({ iso: postDays[i], tpl, seed });
  seed += 1;
}

// Ensure at least one slot
if (!slots.length) {
  slots.push({
    iso: postStart,
    tpl: disbursementTemplates[0],
    seed: 1,
  });
}

const totalWeight = slots.reduce((s, sl) => s + sl.tpl[2], 0);
let allocated = 0;
const disbursements = slots.map((sl, idx) => {
  const isLast = idx === slots.length - 1;
  let amount;
  if (isLast) {
    amount = round2(TO_DISBURSE - allocated);
  } else {
    const raw = (TO_DISBURSE * sl.tpl[2]) / totalWeight;
    // jitter ±8% but keep positive
    const jitter = 1 + ((sl.seed % 17) - 8) / 100;
    amount = round2(Math.max(25, raw * jitter));
    // don't overshoot before last
    if (allocated + amount > TO_DISBURSE - 50 * (slots.length - idx - 1)) {
      amount = round2(
        Math.max(25, TO_DISBURSE - allocated - 50 * (slots.length - idx - 1))
      );
    }
  }
  allocated = round2(allocated + amount);
  const [desc, type, , meta] = sl.tpl;
  return {
    iso: sl.iso,
    desc,
    type,
    amount,
    credit: false,
    metadata: {
      ...meta,
      plan: meta.plan || null,
      forensic: 'capital_disbursement',
      capitalSource: 'june4_800k',
      seed: sl.seed,
    },
  };
});

// Fix floating remainder on last debit
{
  const sum = round2(disbursements.reduce((s, d) => s + d.amount, 0));
  const delta = round2(TO_DISBURSE - sum);
  if (delta !== 0 && disbursements.length) {
    disbursements[disbursements.length - 1].amount = round2(
      disbursements[disbursements.length - 1].amount + delta
    );
  }
}

disbursements.forEach((r) => rows.push(r));

// —— ~$14k external transfer to 401(k) (residual of capital) ——
rows.push({
  iso: k401Iso,
  desc: 'External transfer · 401(k) custodian contribution',
  type: 'External transfer',
  amount: K401_TRANSFER,
  credit: false,
  metadata: {
    category: 'retirement_401k',
    plan: null,
    forensic: 'capital_residual_to_401k',
    capitalSource: 'june4_800k',
    amountUsd: K401_TRANSFER,
    destinationType: '401k',
    destinationLabel: '401(k) custodial account',
    transferApi: 'external',
  },
});

// —— Normalize / sort / id ——
rows.sort((a, b) => (a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : 0));

const txns = rows.map((r, idx) => ({
  id: 't' + (idx + 1),
  desc: r.desc,
  type: r.type,
  date: fmt(r.iso),
  amount: round2(r.amount),
  credit: Boolean(r.credit),
  metadata: r.metadata || null,
  _iso: r.iso,
}));

// Newest first for UI
txns.sort((a, b) => (a._iso < b._iso ? 1 : a._iso > b._iso ? -1 : 0));

const out = txns.map(({ _iso, ...rest }) => rest);

const credits = out.filter((t) => t.credit).reduce((s, t) => s + t.amount, 0);
const debits = out.filter((t) => !t.credit).reduce((s, t) => s + t.amount, 0);
const end = round2(credits - debits);
const capitalDisbursed = out
  .filter((t) => t.metadata?.forensic === 'capital_disbursement')
  .reduce((s, t) => s + t.amount, 0);
const k401 = out.find((t) => t.metadata?.category === 'retirement_401k');

console.log({
  count: out.length,
  credits: round2(credits),
  debits: round2(debits),
  endBalance: end,
  june4Deposit: JUNE4_DEPOSIT,
  capitalDisbursed: round2(capitalDisbursed),
  k401Transfer: k401 ? k401.amount : null,
  k401Date: k401 ? k401.date : null,
  auditThrough: TODAY_ISO,
  prepaidBills: out.filter((t) => t.metadata?.plan === 'prepaid').length,
});

const outPath = path.join(__dirname, '..', 'history-txns.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log('wrote', outPath);

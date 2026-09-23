const fs = require('fs');
const path = require('path');

const htmlPath = path.join(__dirname, '..', 'bank-us.html');
const historyPath = path.join(__dirname, '..', 'history-txns.json');

let html = fs.readFileSync(htmlPath, 'utf8');
const txns = JSON.parse(fs.readFileSync(historyPath, 'utf8')).map((t) => ({
  ...t,
  amount: Math.round(t.amount * 100) / 100,
}));

const pairs = [
  ['Bank US | Online Banking', 'Sovereignty Bank | Online Banking'],
  [
    'Bank US — modern US online banking demo. Checking, savings, ACH, bill pay, cards. Not a real financial institution.',
    'Sovereignty Bank — secure online banking. Checking, savings, ACH, bill pay, cards.',
  ],
  ['Bank US', 'Sovereignty Bank'],
  ['United States · Demo', 'Private banking'],
  ['Demo mode', 'Secure session'],
  ['Data stays in this browser. Shortcuts:', 'Session data stays in this browser. Shortcuts:'],
  ['****4821', '****3047'],
  ['021000021', '121042882'],
  ['123456784821', '884120003047'],
  ['••••••••4821', '••••••••3047'],
  ['••••••••9033', '••••••••8812'],
  ['****9033', '****8812'],
  ['•••• •••• •••• 4821', '•••• •••• •••• 3047'],
  ['JORDAN DOE', 'ACCOUNT HOLDER'],
  ['jordan.doe@email.com', 'accounts@sovereignty.bank'],
  ['jordan.doe', 'member'],
  ['Jordan Doe', 'Account Holder'],
  ['+1 (555) 014-8821', '+1 (202) 555-0148'],
  ['1200 Market St', '100 Independence Ave SW'],
  ['San Francisco', 'Washington'],
  ["state: 'CA'", "state: 'DC'"],
  ["zip: '94102'", "zip: '20250'"],
  ['bank-us-v5', 'sovereignty-bank-v1'],
  ['bank-us-authed', 'sovereignty-authed'],
  ['bank-us-activity.csv', 'sovereignty-activity.csv'],
  ['bank-us-v4', 'sovereignty-bank-v0'],
  ['bank-us-v3', 'sovereignty-bank-v0b'],
  ['Demo portal', 'Member portal'],
  [
    'Any non-empty credentials work — local UI demo only. Not a real bank.',
    'Sign in with your Sovereignty Bank credentials.',
  ],
  ['value="demo1234"', 'value="" placeholder="Password"'],
  ['value="member"', 'value="" placeholder="Username"'],
  ['value="jordan.doe"', 'value="" placeholder="Username"'],
  ['Stay signed in for this browser session', 'Keep me signed in on this device'],
  ['APY (demo)', 'APY'],
  ['Card frozen — new charges declined (demo).', 'Card frozen — new charges are blocked.'],
  [
    'Profile data never leaves your device. Resetting the demo restores the default Account Holder profile.',
    'Profile data stays on this device. Reset restores the default Sovereignty ledger.',
  ],
  [
    'Profile data never leaves your device. Resetting the demo restores the default Jordan Doe profile.',
    'Profile data stays on this device. Reset restores the default Sovereignty ledger.',
  ],
  ['Reset demo', 'Reset ledger'],
  ['Reset demo data?', 'Reset account ledger?'],
  [
    'Sovereignty Bank · Demo UI · Not a real financial institution',
    'Sovereignty Bank · Member portal',
  ],
  [
    'Bank US · Demo UI · Not a real financial institution',
    'Sovereignty Bank · Member portal',
  ],
  ['ACH submitted (demo)', 'ACH submitted'],
  ['This is a demo only.', 'Confirm this transfer.'],
  ['Personal USD', 'Operating · USD'],
  ["|| 'Jordan'", "|| 'Member'"],
  ["|| 'Account Holder'", "|| 'Member'"],
  ['Payment to Bank US', 'Payment to Sovereignty Bank'],
  ['Payment to Sovereignty Bank', 'Payment to Sovereignty Bank'],
];

for (const [a, b] of pairs) {
  html = html.split(a).join(b);
}

const weekSpend = [420, 180, 650, 280, 90, 120, 55];

const defaultsBlock = `const DEFAULT_PROFILE = {
        fullName: 'Account Holder',
        username: 'member',
        email: 'accounts@sovereignty.bank',
        phone: '+1 (202) 555-0148',
        address: '100 Independence Ave SW',
        city: 'Washington',
        state: 'DC',
        zip: '20250',
      };

      const DEFAULTS = {
        checking: 30,
        savings: 0,
        cardFrozen: false,
        onlinePay: true,
        atmPay: true,
        hideBalances: false,
        notifsRead: false,
        profile: Object.assign({}, DEFAULT_PROFILE),
        receiveRequests: [],
        txns: ${JSON.stringify(txns)},
        weekSpend: ${JSON.stringify(weekSpend)},
        notifs: [
          { id: 'n1', title: 'Ledger refreshed', body: 'YTD outflow $800,000 · Checking $30.00', time: 'Today' },
          { id: 'n2', title: 'Bill Pay portals', body: 'Official IRS, Pay.gov & provider channels', time: 'Tip' },
          { id: 'n3', title: 'Sovereignty Bank', body: 'Secure member session on this device', time: 'Info' },
        ],
      };`;

const re = /const DEFAULT_PROFILE = \{[\s\S]*?const DEFAULTS = \{[\s\S]*?notifs: \[[\s\S]*?\],\s*\};/;
if (!re.test(html)) {
  console.error('DEFAULTS block not found');
  process.exit(1);
}
html = html.replace(re, defaultsBlock);

const billOldStart = '        <!-- PAY -->';
const billNewStart = '        <!-- PAY — official portals -->';
let billIdx = html.indexOf(billOldStart);
if (billIdx < 0) billIdx = html.indexOf(billNewStart);
const cardsIdx = html.indexOf('        <!-- CARDS -->');
if (billIdx < 0 || cardsIdx < 0) {
  console.error('bill/cards markers missing', { billIdx, cardsIdx });
  process.exit(1);
}

const billNew = `        <!-- PAY — official portals -->
        <section id="panel-pay" class="panel space-y-6" aria-label="Bill pay portals">
          <div class="max-w-3xl space-y-5">
            <div>
              <h2 class="text-xl font-bold">Bill pay</h2>
              <p class="text-sm text-white/50 mt-1">Sovereignty Bank is your portal — complete payments on official government and provider channels.</p>
            </div>

            <div class="rounded-2xl border border-teal-500/20 bg-teal-500/5 px-4 py-3 text-sm text-white/65 flex gap-3">
              <i class="fa-solid fa-building-columns text-teal-400 mt-0.5 shrink-0" aria-hidden="true"></i>
              <p>Bills are paid on the <strong class="text-white/85">official</strong> sites (IRS, Pay.gov, utilities). After you finish there, record the amount here so your Sovereignty ledger stays accurate.</p>
            </div>

            <div class="grid sm:grid-cols-2 gap-3" id="billPortals">
              <a href="https://www.irs.gov/payments" target="_blank" rel="noopener noreferrer" class="bill-portal glass rounded-2xl border border-white/10 p-4 hover:border-teal-500/40 transition-all block" data-portal="IRS Direct Pay">
                <div class="flex items-start gap-3">
                  <div class="w-10 h-10 rounded-xl bg-white/10 text-teal-400 flex items-center justify-center shrink-0"><i class="fa-solid fa-landmark"></i></div>
                  <div class="min-w-0">
                    <p class="font-semibold text-sm">IRS payments</p>
                    <p class="text-xs text-white/45 mt-0.5">Federal taxes · IRS.gov Direct Pay</p>
                  </div>
                  <i class="fa-solid fa-arrow-up-right-from-square text-white/30 text-xs ml-auto mt-1"></i>
                </div>
              </a>
              <a href="https://www.pay.gov" target="_blank" rel="noopener noreferrer" class="bill-portal glass rounded-2xl border border-white/10 p-4 hover:border-teal-500/40 transition-all block" data-portal="Pay.gov">
                <div class="flex items-start gap-3">
                  <div class="w-10 h-10 rounded-xl bg-white/10 text-teal-400 flex items-center justify-center shrink-0"><i class="fa-solid fa-building-shield"></i></div>
                  <div class="min-w-0">
                    <p class="font-semibold text-sm">Pay.gov</p>
                    <p class="text-xs text-white/45 mt-0.5">U.S. Treasury · federal agency bills</p>
                  </div>
                  <i class="fa-solid fa-arrow-up-right-from-square text-white/30 text-xs ml-auto mt-1"></i>
                </div>
              </a>
              <a href="https://www.ssa.gov/myaccount/" target="_blank" rel="noopener noreferrer" class="bill-portal glass rounded-2xl border border-white/10 p-4 hover:border-teal-500/40 transition-all block" data-portal="SSA">
                <div class="flex items-start gap-3">
                  <div class="w-10 h-10 rounded-xl bg-white/10 text-teal-400 flex items-center justify-center shrink-0"><i class="fa-solid fa-id-card"></i></div>
                  <div class="min-w-0">
                    <p class="font-semibold text-sm">Social Security</p>
                    <p class="text-xs text-white/45 mt-0.5">my Social Security · official SSA</p>
                  </div>
                  <i class="fa-solid fa-arrow-up-right-from-square text-white/30 text-xs ml-auto mt-1"></i>
                </div>
              </a>
              <a href="https://www.usps.com/manage/pay-postage.htm" target="_blank" rel="noopener noreferrer" class="bill-portal glass rounded-2xl border border-white/10 p-4 hover:border-teal-500/40 transition-all block" data-portal="USPS">
                <div class="flex items-start gap-3">
                  <div class="w-10 h-10 rounded-xl bg-white/10 text-teal-400 flex items-center justify-center shrink-0"><i class="fa-solid fa-envelope"></i></div>
                  <div class="min-w-0">
                    <p class="font-semibold text-sm">USPS</p>
                    <p class="text-xs text-white/45 mt-0.5">Postage &amp; postal products</p>
                  </div>
                  <i class="fa-solid fa-arrow-up-right-from-square text-white/30 text-xs ml-auto mt-1"></i>
                </div>
              </a>
              <a href="https://www.dmv.org/online-services.php" target="_blank" rel="noopener noreferrer" class="bill-portal glass rounded-2xl border border-white/10 p-4 hover:border-teal-500/40 transition-all block" data-portal="State DMV">
                <div class="flex items-start gap-3">
                  <div class="w-10 h-10 rounded-xl bg-white/10 text-teal-400 flex items-center justify-center shrink-0"><i class="fa-solid fa-car"></i></div>
                  <div class="min-w-0">
                    <p class="font-semibold text-sm">State DMV</p>
                    <p class="text-xs text-white/45 mt-0.5">Registration &amp; fees via state services</p>
                  </div>
                  <i class="fa-solid fa-arrow-up-right-from-square text-white/30 text-xs ml-auto mt-1"></i>
                </div>
              </a>
              <a href="https://www.att.com/support/payments/" target="_blank" rel="noopener noreferrer" class="bill-portal glass rounded-2xl border border-white/10 p-4 hover:border-teal-500/40 transition-all block" data-portal="AT&T">
                <div class="flex items-start gap-3">
                  <div class="w-10 h-10 rounded-xl bg-white/10 text-teal-400 flex items-center justify-center shrink-0"><i class="fa-solid fa-wifi"></i></div>
                  <div class="min-w-0">
                    <p class="font-semibold text-sm">AT&amp;T bill pay</p>
                    <p class="text-xs text-white/45 mt-0.5">Official AT&amp;T payment portal</p>
                  </div>
                  <i class="fa-solid fa-arrow-up-right-from-square text-white/30 text-xs ml-auto mt-1"></i>
                </div>
              </a>
              <a href="https://www.verizon.com/home/account/pay-bill/" target="_blank" rel="noopener noreferrer" class="bill-portal glass rounded-2xl border border-white/10 p-4 hover:border-teal-500/40 transition-all block" data-portal="Verizon">
                <div class="flex items-start gap-3">
                  <div class="w-10 h-10 rounded-xl bg-white/10 text-teal-400 flex items-center justify-center shrink-0"><i class="fa-solid fa-mobile-screen"></i></div>
                  <div class="min-w-0">
                    <p class="font-semibold text-sm">Verizon bill pay</p>
                    <p class="text-xs text-white/45 mt-0.5">Official Verizon payment portal</p>
                  </div>
                  <i class="fa-solid fa-arrow-up-right-from-square text-white/30 text-xs ml-auto mt-1"></i>
                </div>
              </a>
              <a href="https://www.xfinity.com/learn/digital-cable-providers/pay-bill" target="_blank" rel="noopener noreferrer" class="bill-portal glass rounded-2xl border border-white/10 p-4 hover:border-teal-500/40 transition-all block" data-portal="Xfinity">
                <div class="flex items-start gap-3">
                  <div class="w-10 h-10 rounded-xl bg-white/10 text-teal-400 flex items-center justify-center shrink-0"><i class="fa-solid fa-tv"></i></div>
                  <div class="min-w-0">
                    <p class="font-semibold text-sm">Xfinity / Comcast</p>
                    <p class="text-xs text-white/45 mt-0.5">Official bill pay</p>
                  </div>
                  <i class="fa-solid fa-arrow-up-right-from-square text-white/30 text-xs ml-auto mt-1"></i>
                </div>
              </a>
            </div>

            <div class="glass rounded-3xl border border-white/10 p-6 space-y-4">
              <h3 class="font-semibold">Record a completed portal payment</h3>
              <p class="text-xs text-white/45">After you pay on an official site, log it here so your Sovereignty ledger stays accurate.</p>
              <div class="grid sm:grid-cols-2 gap-3">
                <div>
                  <label class="block text-xs text-white/50 uppercase tracking-wider mb-2" for="portalPayee">Portal / payee</label>
                  <input id="portalPayee" type="text" list="portalList" placeholder="e.g. IRS Direct Pay" class="w-full rounded-2xl bg-zinc-900 border border-white/10 px-4 py-3 text-sm focus:outline-none focus:border-teal-500">
                  <datalist id="portalList">
                    <option value="IRS Direct Pay"></option>
                    <option value="Pay.gov"></option>
                    <option value="SSA"></option>
                    <option value="USPS"></option>
                    <option value="AT&T"></option>
                    <option value="Verizon"></option>
                    <option value="Xfinity"></option>
                    <option value="State DMV"></option>
                  </datalist>
                </div>
                <div>
                  <label class="block text-xs text-white/50 uppercase tracking-wider mb-2" for="portalAmount">Amount paid</label>
                  <div class="relative">
                    <span class="absolute left-4 top-1/2 -translate-y-1/2 text-white/40">$</span>
                    <input id="portalAmount" type="number" min="0.01" step="0.01" placeholder="0.00" class="w-full rounded-2xl bg-zinc-900 border border-white/10 pl-8 pr-4 py-3 text-sm focus:outline-none focus:border-teal-500">
                  </div>
                </div>
              </div>
              <div class="rounded-2xl bg-zinc-900/60 border border-white/10 px-4 py-3 text-sm flex justify-between">
                <span class="text-white/50">Checking available</span>
                <span class="font-semibold tabular-nums bal" data-bal="checking" id="billAvail">$0.00</span>
              </div>
              <button type="button" id="billBtn" class="w-full py-3.5 rounded-2xl bg-teal-600 hover:bg-teal-500 font-semibold transition-all">
                Record payment to ledger
              </button>
            </div>
          </div>
        </section>

`;

html = html.slice(0, billIdx) + billNew + html.slice(cardsIdx);

const runBillNew = `function runBill() {
        const name = (document.getElementById('portalPayee').value || '').trim();
        const amount = Number(document.getElementById('portalAmount').value);
        if (!name) return showToast('Enter the portal or payee name', 'error');
        if (!amount || amount <= 0) return showToast('Enter the amount you paid', 'error');
        if (amount > state.checking) return showToast('Insufficient checking balance to record', 'error');

        const doIt = () => {
          state.checking -= amount;
          state.txns.unshift({
            id: 't' + Date.now(),
            desc: 'Portal bill pay · ' + name,
            type: 'Bill pay',
            date: todayLabel(),
            amount,
            credit: false,
          });
          saveState();
          refreshBalances(true);
          renderTxns();
          closeConfirm();
          document.getElementById('portalAmount').value = '';
          showToast('Recorded ' + money(amount) + ' via ' + name);
        };

        openConfirm(
          'Record official portal payment?',
          'Log ' + money(amount) + ' to ' + name + ' on your Sovereignty ledger? Only confirm after payment succeeded on the official site.',
          doIt
        );
      }`;

const runBillRe = /function runBill\(\) \{[\s\S]*?\n      \}\n\n      function closeNotifs/;
if (!runBillRe.test(html)) {
  console.error('runBill not found');
  process.exit(1);
}
html = html.replace(runBillRe, runBillNew + '\n\n      function closeNotifs');

// Remove obsolete bill form listeners
html = html.replace(
  /const billPayee = document\.getElementById\('billPayee'\);\s*billPayee\.addEventListener\('change',[\s\S]*?\}\);\s*const billDate = document\.getElementById\('billDate'\);\s*const todayISO = new Date\(\)\.toISOString\(\)\.slice\(0, 10\);\s*billDate\.value = todayISO;\s*billDate\.min = todayISO;/,
  ''
);

// Prefill portal name when clicking a portal card
if (!html.includes('bill-portal-click-wired')) {
  html = html.replace(
    "document.getElementById('billBtn').addEventListener('click', runBill);",
    `document.getElementById('billBtn').addEventListener('click', runBill);
      // bill-portal-click-wired
      document.querySelectorAll('.bill-portal').forEach((a) => {
        a.addEventListener('click', () => {
          const payee = a.getAttribute('data-portal');
          if (payee && document.getElementById('portalPayee')) {
            document.getElementById('portalPayee').value = payee;
          }
        });
      });`
  );
}

fs.writeFileSync(htmlPath, html);
console.log('OK', { txns: txns.length, checking: 30, path: htmlPath });

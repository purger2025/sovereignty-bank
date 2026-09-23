# Sovereignty Bank

Mobile banking UI + Express API.

- **Brand:** Sovereignty Bank  
- **Location:** 512 Oak Street 214, Scranton, PA 18508  
- **Test accounts:** seeded locally (credentials not shown in the UI — ask the operator)  
- **New users:** signup → auto pre-validation → ID upload KYC → admin approval → Unit virtual account  
- **Database:** Railway **Postgres only** (`DATABASE_URL`). Supabase is not used.

---

## Local setup

```powershell
cd C:\Users\ISMART\bank-app
npm install
copy .env.example .env
# put Stripe keys + admin credentials in .env
npm start
```

| Surface | URL |
|--------|-----|
| **Client app** | http://localhost:4242/bank-us.html |
| **Admin backend** | http://localhost:4242/admin.html |
| **Health** | http://localhost:4242/api/health |
| **Config** | http://localhost:4242/api/config |

---

## Admin backend login

| Field | Default (change in `.env`) |
|--------|----------------------------|
| Username | `admin` |
| Password | `AdminChangeMe!` |
| Admin key (optional) | `sovereignty-admin-key` |

Env vars:

```
ADMIN_USER=admin
ADMIN_PASS=AdminChangeMe!
ADMIN_KEY=sovereignty-admin-key
KYC_AUTO_APPROVE=0
```

With `KYC_AUTO_APPROVE=0` (recommended):

1. Signup pre-validation **auto-accepts**
2. User uploads government ID + KYC package  
3. Gateway **pre-validates** package  
4. **Admin** approves in `/admin.html` → provisions virtual account  

API alternative:

```http
POST /api/admin/login
{ "username": "admin", "password": "AdminChangeMe!" }

POST /api/admin/kyc/approve
Authorization: Bearer <admin-token>
{ "userId": "user_..." }
```

Or header `x-admin-key: sovereignty-admin-key`.

---

## New user flow

1. **Open account** (`/bank-us.html` → Open an account)  
   - Email required, phone optional  
   - Signup pre-validation auto-accepted  
2. **Sign in**  
3. **Profile → Verify identity**  
   - Legal name, DOB, SSN last 4, ID type/number  
   - **Upload government ID** (JPEG/PNG/WEBP/PDF)  
4. **Pre-validation gateway** runs automatically  
5. **Admin** reviews ID in `/admin.html` → **Approve + provision VA**  
6. User can receive deposits (card always; bank transfer needs Stripe Bank transfers enabled)

### MVP test logins

Credentials for seeded accounts are **not** published in the client UI or public API.  
Operators: see local seed in `server.js` / private ops notes only.

Virtual accounts prefer **Unit** (`UNIT_TOKEN`). Stripe remains for **card Checkout** deposits.

### Railway (public URL + Postgres)

This is the intended host. Do **not** add Supabase, Redis, or Mongo.

1. New Railway project → **Deploy from local folder** `C:\Users\ISMART\bank-app` (or GitHub)  
2. **Add Postgres** (not Redis / Mongo)  
3. Variables: copy Stripe, Unit, `ADMIN_*`, and let Railway inject **`DATABASE_URL`**  
4. Start command: `node server.js`  
5. Public address: Railway → service → **Settings → Networking → Generate domain**

That Railway `https://….up.railway.app` URL is the web address for the team.

Local (this PC only, while `npm start` is running):

| Surface | URL |
|--------|-----|
| Client | http://127.0.0.1:4242/bank-us.html |
| Admin | http://127.0.0.1:4242/admin.html |
| Health | http://127.0.0.1:4242/api/health |

---

## Netlify (optional static client)

Not required if Railway serves `bank-us.html`. Use only if you split the UI.

### 1. Backend (API)

```powershell
cd C:\Users\ISMART\bank-app
npm start
# public HTTPS URL, e.g. https://sovereignty-api.example.com
```

Set `BASE_URL` and `CORS_ORIGINS` to include your Netlify domain.

### 2. Netlify site

1. Connect repo or drag-drop this folder  
2. Build command: `node scripts/netlify-config.js` (or leave default from `netlify.toml`)  
3. Publish directory: `.`  
4. Environment variable:

| Variable | Value |
|----------|--------|
| `SOVEREIGNTY_API` | `https://your-backend-host.example.com` |

### 3. Client links (after Netlify deploy)

Replace `YOUR-SITE` with your Netlify subdomain:

| Page | Link |
|------|------|
| **Client banking app** | `https://YOUR-SITE.netlify.app/` or `/bank-us.html` |
| **Admin backend** | `https://YOUR-SITE.netlify.app/admin` or `/admin.html` |
| **API (on backend host)** | `https://YOUR-API.../api/health` |

### Quick Netlify drag-and-drop

1. Open https://app.netlify.com/drop  
2. Drag the `C:\Users\ISMART\bank-app` folder (or deploy via CLI below)  
3. Site settings → Environment variables → `SOVEREIGNTY_API` = your public API URL  
4. Trigger redeploy so `scripts/netlify-config.js` writes `config.js`

```powershell
cd C:\Users\ISMART\bank-app
npx netlify deploy --dir=. --prod
# set SOVEREIGNTY_API in Netlify UI to your backend, e.g. https://sovereignty-api.onrender.com
```

**Local client (while API runs):** http://localhost:4242/bank-us.html  
**Local admin:** http://localhost:4242/admin.html

`config.js` is generated at build time with `window.SOVEREIGNTY_API`.

Manual override in browser console:

```js
localStorage.setItem('sovereignty_api_base', 'https://your-backend-host.example.com');
location.reload();
```

---

## Unit (virtual accounts)

Primary path for **routing + account numbers** after KYC approval.

1. Create a Unit org (sandbox): https://app.s.unit.sh  
2. Copy API token → `.env`:

```
UNIT_TOKEN=your_unit_token
UNIT_API_URL=https://api.s.unit.sh
UNIT_DEPOSIT_PRODUCT=checking
```

3. Restart `npm start` → Profile → **Issue virtual account** (or admin approve KYC)

Flow: Unit individual application → customer → deposit account (ABA rails).

## Stripe (card deposits)

- Put live/test keys in `.env`  
- Card Checkout deposits work without Bank Transfers  
- Stripe Bank Transfers is only a **fallback** if Unit is not configured  

```powershell
stripe login
npm run stripe:listen
```

Copy `whsec_…` into `STRIPE_WEBHOOK_SECRET`.

---

## API (selected)

| Method | Path | Notes |
|--------|------|--------|
| POST | `/api/auth/signup` | Create member + auto pre-validation |
| POST | `/api/auth/login` | Session + device OTP |
| POST | `/api/kyc/submit` | KYC + **ID upload** + auto gateway |
| POST | `/api/kyc/gateway/verify` | Pre-validation checks |
| POST | `/api/admin/login` | Admin session |
| GET | `/api/admin/kyc/pending` | Queue |
| POST | `/api/admin/kyc/approve` | Approve + issue VA |
| POST | `/api/accounts/virtual/issue` | Stripe VA after KYC |
| POST | `/api/transfer` | Internal / external (wraps destination APIs) |
| POST | `/api/stripe/create-bank-transfer` | Inbound bank transfer PI |
| POST | `/api/stripe/create-checkout` | Card deposit |

---

## Notes

- Do **not** invent fake bank routing numbers. Virtual accounts come from **Stripe** after approval.  
- `data/` is gitignored (users, sessions, KYC ID files).  
- Rotate Stripe keys and `ADMIN_PASS` if this machine was shared.  

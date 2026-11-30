# Zana POS Receipt Redesign & QR Deployment Guide

This guide describes production deployment requirements for the receipt redesign, offline counter numbering, public receipt QR verification system, credit notes, and VAT invoicing.

---

## 1. Database Migrations, Account Provisioning & Required Boot Order

Production enforces strict separation between the schema-migration MySQL account (`DB_MIGRATION_USER`) and the runtime application MySQL account (`DB_USER`).

### Required Execution Order (Every Release)
Follow this exact production sequence: **backup → migrate → clear permission cache → provision grants → deploy backend → deploy web/OTA**. Always deploy the **backend service before the web frontend and mobile OTA updates** so new API routes, enum values, and additive schema columns are live before clients consume them.

1. **Take a Consistent Database Backup:**
   ```bash
   mysqldump --single-transaction --routines --triggers -u "$DB_ADMIN_USER" -p "$DB_NAME" > "/secure/backups/${DB_NAME}_$(date -u +%Y%m%dT%H%M%SZ).sql"
   ```
2. **Run Database Migrations (`DB_MIGRATION_USER` / `DB_MIGRATION_PASS`):**
   ```bash
   cd backend
   NODE_ENV=production DB_MIGRATION_USER=... DB_MIGRATION_PASS=... npx sequelize-cli db:migrate
   ```
   - **Existing `MpesaIncomingPayments` Maintenance Gate (`MPESA_INCOMING_MIGRATION_MAINTENANCE`):**
     If deploying onto an older database where `MpesaIncomingPayments` already existed with narrower columns or missing constraints, migration `20261121115645-create-mpesa-incoming-payments.js` fails closed before running `ALTER TABLE` so live traffic is not stalled by unexpected metadata locks. Quiesce writes during a maintenance window and set `MPESA_INCOMING_MIGRATION_MAINTENANCE=true` for that migration run, then reset it to `false`.
   - **Clear Role Permission Cache in Redis (`permissions:org:*`):**
     After any migration that backfills `RolePermissions` (such as `20261127090000-add-credit-report-view-permission.js`), clear cached role permissions in Redis so existing organizations see the new permissions immediately rather than waiting for the 1-hour (`CACHE_TTL = 3600s`) cache TTL to expire:
     ```bash
     redis-cli --scan --pattern "permissions:org:*" | xargs -r redis-cli del
     ```
3. **Grant Least-Privilege Runtime Permissions on New Tables (`npm run db:provision-accounts`):**
   ```bash
   cd backend
   # Pass --no-write-env whenever .env / secrets are managed externally (CI/CD, Docker, Vault, cloud dashboards)
   DB_ADMIN_USER=... DB_ADMIN_PASS=... DB_ACCOUNT_HOST=172.28.0.% npm run db:provision-accounts -- --no-write-env
   ```
   - Grants `SELECT, INSERT, UPDATE, DELETE` on all business tables (including any tables newly created by Step 2) and **only `SELECT, INSERT`** on `CustomerCreditLedgerEntries` (no `UPDATE` or `DELETE`).
   - **Docker Production `DB_ACCOUNT_HOST` Guidance (Do NOT pin a single container IP):**
     - In `docker-compose.prod.yml`, `backend`, `backend-migrate`, and `mysql` communicate over the `zana-internal-net` bridge network, where individual containers receive dynamic bridge IPs across rebuilds and restarts. Never pin `DB_ACCOUNT_HOST` to a single ephemeral container IP (such as `172.18.0.4`), and never open accounts to the global `'%'` wildcard.
     - **Recommended Stable Value:** Assign an explicit IPAM subnet (e.g. `172.28.0.0/24`) to `zana-internal-net` and set `DB_ACCOUNT_HOST=172.28.0.%` (or `172.28.0.0/255.255.255.0`), or match your private bridge CIDR (e.g. `172.%.%.%` / `172.18.0.0/255.255.0.0`). This survives container recreations, covers both `backend` and `backend-migrate`, and works even when MySQL `skip-name-resolve` is enabled.
   - **Idempotent Credential Behaviour:** Re-running `npm run db:provision-accounts` **preserves existing passwords** for existing MySQL users so live `.env` / secrets-manager credentials are not invalidated. Always pass `--no-write-env` (`PROVISION_NO_WRITE_ENV=true`) when environment variables are managed externally; pass `--rotate-passwords` (`ROTATE_DB_PASSWORDS=true`) only when intentionally rotating database passwords.
4. **Deploy and Start Backend Application (`DB_USER` / `DB_PASS`):**
   - Deploy and start the updated backend before publishing web or mobile OTA updates.
   - On boot (`NODE_ENV=production`), `verifyRuntimeLedgerImmutabilityGrants` inspects `SHOW GRANTS FOR CURRENT_USER()` controlled by `CREDIT_LEDGER_GRANT_CHECK_MODE` (`'warn'` default in this release, or `'enforce'`):
     - In **`warn`** mode (default), each violation (e.g., default `zana_app` Docker account still holding `ALL PRIVILEGES ON <DB_NAME>.*` before provisioning) is logged at `error` level on startup and boot continues so existing deployments are not broken unexpectedly.
     - **Moving Production to `enforce`:**
       1. Run `sequelize-cli db:migrate` (`DB_MIGRATION_USER`).
       2. Clear `permissions:org:*` cache keys in Redis (or wait 1 hour for cache TTL expiry).
       3. Run `npm run db:provision-accounts` (`DB_ADMIN_USER`) to strip schema-wide privileges and grant `SELECT, INSERT` only on `CustomerCreditLedgerEntries`.
       4. Verify `SHOW GRANTS FOR '<runtime_user>'@'<host>'` shows no `*.*` or `<DB_NAME>.*` write grants and only `SELECT, INSERT` on `CustomerCreditLedgerEntries`.
       5. Set `CREDIT_LEDGER_GRANT_CHECK_MODE=enforce` in production `.env` / environment and restart the backend so any future grant regression fails fast (`exit 1`).
5. **Deploy Web Frontend and Mobile OTA Updates:**
   - Publish web assets and mobile OTA bundles only after backend health checks pass.

### Optional Second-Layer Database Triggers (`BEFORE UPDATE` / `BEFORE DELETE`)
- **MySQL 8 Binlog Constraint:** When binary logging is enabled (`log_bin = ON`, default in MySQL 8) and `log_bin_trust_function_creators = OFF` (default), `CREATE TRIGGER` requires `SUPER` / `SYSTEM_VARIABLES_ADMIN` privileges, which `DB_MIGRATION_USER` intentionally does not hold (`ER_BINLOG_CREATE_ROUTINE_NEED_SUPER`). Triggers are therefore **not** embedded in standard `sequelize-cli` migrations.
- **DBA Hardening Script (Optional Second Layer):** A DBA (`DB_ADMIN_USER`) can apply engine-level immutability triggers on `CustomerCreditLedgerEntries` (and `CustomerCreditPaymentAllocations`, which are also append-only in normal operation):
  ```sql
  DELIMITER $$
  CREATE TRIGGER trg_forbid_credit_ledger_update
  BEFORE UPDATE ON CustomerCreditLedgerEntries
  FOR EACH ROW
  BEGIN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'CustomerCreditLedgerEntries is append-only; UPDATE is forbidden';
  END$$

  CREATE TRIGGER trg_forbid_credit_ledger_delete
  BEFORE DELETE ON CustomerCreditLedgerEntries
  FOR EACH ROW
  BEGIN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'CustomerCreditLedgerEntries is append-only; DELETE is forbidden';
  END$$
  DELIMITER ;
  ```

### Historical Receipt & Credit Note Migrations (Reference)
The receipt/credit-note migrations executed in sequence:

1. **`20261023000000-create-invoice-sequences-table.js`**
   - Creates the `InvoiceSequences` table.
   - Enforces unique constraint `(shopId, date)` for atomic, per-shop, per-day serial sequence locking (`SELECT ... FOR UPDATE`).
2. **`20261024000000-add-receipt-redesign-fields-to-sales-and-settings.js`**
   - Adds `receiptNumber VARCHAR(32) NULL` to `Sales` with unique constraint `(shopId, receiptNumber)`.
   - Adds `cashierName VARCHAR(120) NULL`, `taxAmount DECIMAL(10,2) NULL`, `taxRate DECIMAL(5,2) NULL`, `taxInclusive BOOLEAN NULL`, and `changeAmount DECIMAL(10,2) NULL` to `Sales`.
   - Adds `branch VARCHAR(100) NULL`, `tagline VARCHAR(255) NULL`, `showPoweredBy BOOLEAN DEFAULT true`, and `qrEnabled BOOLEAN DEFAULT false` to `SystemSettings`.
3. **`20261025000000-add-receipt-token-hash-to-sales.js`**
   - Adds `receiptTokenHash CHAR(64) NULL` to `Sales`.
   - Creates unique index `sales_receipt_token_hash_unique` on `receiptTokenHash`.
4. **`20261026000000-add-vat-registered-to-system-settings.js`**
   - Adds `vatRegistered BOOLEAN NOT NULL DEFAULT 0` to `SystemSettings`.
5. **`20261026120000-create-credit-note-sequences-and-credit-notes.js`**
   - Creates `CreditNoteSequences` table with `(shopId, date)` unique index for sequential `CN-YYYYMMDD-NNNN` sequence locking.
   - Adds `creditNoteNumber` with unique constraint `(shopId, creditNoteNumber)`.
6. **`20261026130000-add-auto-print-receipt-to-system-settings.js`**
   - Adds `autoPrintReceipt BOOLEAN NOT NULL DEFAULT 0` to `SystemSettings`.

---

## 2. Required Environment Variables

### Backend (`backend/.env` / `.env.prod`)
- `DB_ACCOUNT_HOST`: MySQL client host/subnet mask used by `npm run db:provision-accounts`. Set to `127.0.0.1` for local host deployments, or the internal Docker bridge subnet (e.g. `172.28.0.%` / `172.28.0.0/255.255.255.0` matching `zana-internal-net`) in production Docker Compose. Never pin a single ephemeral container IP or use `'%'`.
- **Flutterwave SaaS Subscription Card Payments:**
  - `FLW_SECRET_KEY`: Flutterwave secret API key used for hosted checkout initiation and transaction verification.
  - `FLW_SECRET_HASH`: Secret hash configured in the Flutterwave dashboard; used to verify the webhook `verif-hash` header.
  - `FLW_BILLING_REDIRECT_URL`: Public HTTPS frontend return URL for `/billing/complete` or the deployed billing route. Production startup rejects missing values, localhost, or non-HTTPS URLs.
  - Set all three variables in `.env.prod` before starting `docker-compose.prod.yml`; Compose refuses to start if they are missing.
- `DB_USER`, `DB_PASS`: Least-privilege runtime MySQL account (`SELECT, INSERT` only on `CustomerCreditLedgerEntries`).
- `CREDIT_LEDGER_GRANT_CHECK_MODE`: `'warn'` (default in this release) or `'enforce'`. Set to `'enforce'` after running `npm run db:provision-accounts` so startup fails fast if `DB_USER` holds `UPDATE`/`DELETE` or schema-wide write grants.
- `DB_MIGRATION_USER`, `DB_MIGRATION_PASS`: Schema migration MySQL account used by `backend-migrate` (`sequelize-cli db:migrate` under `NODE_ENV=production`).
- `TEST_DB_NAME`, `TEST_DB_USER`, `TEST_DB_PASS`: Dedicated test database and credentials (never point tests at `DB_NAME`).
- `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`: Redis connection for distributed rate limiting (`30 req/min/IP` on `/api/public/receipts/:token`, `1000 req/min/IP` valid-secret vs `60 req/min/IP` failed-auth on C2B webhooks).
- **Safaricom Daraja C2B Webhook Security & Zero-Downtime Cutover:**
  - `MPESA_C2B_WEBHOOK_SECRET`: Generate a 64-character hex secret (`openssl rand -hex 32`).
  - `MPESA_C2B_BASE_URL` *(optional)*: Explicit HTTPS origin (e.g. `https://api.example.com`) used by `POST /api/c2b/register` (and `/api/mpesa/c2b/register`). If omitted, `POST /api/c2b/register` derives the base URL from `MPESA_CALLBACK_URL` (requiring one of those env vars and never falling back to `req.hostname`).
  - `MPESA_C2B_IP_ALLOWLIST` *(optional)*: Comma-separated Safaricom Daraja callback egress IPs/CIDRs (e.g. `196.201.214.200,196.201.214.206,196.201.213.114,196.201.214.207,196.201.214.208,196.201.213.44,196.201.212.127/25`).
  - `MPESA_C2B_VALID_RATE_LIMIT_PER_MIN`: Configurable per-IP limit for callbacks presenting a valid `MPESA_C2B_WEBHOOK_SECRET` (default `1000` req/min/IP so valid callbacks are never dropped).
  - `MPESA_C2B_FAILED_AUTH_RATE_LIMIT_PER_MIN` / `MPESA_C2B_RATE_LIMIT_PER_MIN`: Strict per-IP limit for failed-auth / unauthenticated attempts (default `60` req/min/IP) in an isolated bucket so failed attempts never exhaust valid-callback quota.
  - `MPESA_C2B_VERIFY_TRANSACTION_STATUS`: Defaults to `false`. Set to `true` (alongside `MPESA_INITIATOR_NAME`, `MPESA_SECURITY_CREDENTIAL`, `MPESA_TRANSACTION_STATUS_RESULT_URL`) to verify receipts via Daraja Transaction Status API before claim.
  - **Safaricom Daraja C2B Callback URL Registration & Secret Rotation:**
    - **Keyword Restriction (Avoid `"mpesa"` / `"safaricom"`):** Safaricom Daraja callback registration may reject URLs containing keywords such as `"mpesa"` or `"safaricom"`. Always register the `/api/c2b/...` endpoints mounted by the backend:
      - `ValidationURL`: `https://<API_DOMAIN>/api/c2b/validation/<MPESA_C2B_WEBHOOK_SECRET>`
      - `ConfirmationURL`: `https://<API_DOMAIN>/api/c2b/confirmation/<MPESA_C2B_WEBHOOK_SECRET>`
    - **Using `POST /api/c2b/register` (or `POST /api/mpesa/c2b/register`):** This admin-only endpoint requires `MPESA_C2B_WEBHOOK_SECRET` (>= 32 chars) and `MPESA_C2B_BASE_URL` (or `MPESA_CALLBACK_URL`), never trusts `req.hostname`, and submits `/api/c2b/validation/<secret>` and `/api/c2b/confirmation/<secret>` (no `"mpesa"` in the callback path) to Daraja.
    - **Single-Registration Constraint in Production Daraja:** Production Daraja may allow a `ValidationURL`/`ConfirmationURL` pair to be registered **only once per shortcode**; modifying it afterward can require **Safaricom support / Daraja portal intervention**. Preserve `MPESA_C2B_WEBHOOK_SECRET` stably in external secret management (do not regenerate it on routine deploys).
    - **Zero-Downtime Legacy Cutover (from unauthenticated paths):**
      1. Deploy backend with `MPESA_C2B_WEBHOOK_SECRET=<secret>`, `MPESA_C2B_ALLOW_LEGACY_UNAUTHENTICATED_PATHS=true`, and `MPESA_C2B_LEGACY_DEPRECATION_DATE=<YYYY-MM-DD>` (UTC cutoff) while Daraja points to `/api/c2b/validation/<secret>` and `/api/c2b/confirmation/<secret>`.
      2. Confirm live C2B callbacks arrive on `/api/c2b/validation/<secret>` and `/api/c2b/confirmation/<secret>`, then set `MPESA_C2B_ALLOW_LEGACY_UNAUTHENTICATED_PATHS=false` (legacy paths also close automatically after `MPESA_C2B_LEGACY_DEPRECATION_DATE`).
    - **Secret-Rotation Procedure (once locked on secret paths):**
      1. Generate `<NEW_SECRET>` (`openssl rand -hex 32`) and schedule the `ValidationURL` / `ConfirmationURL` change in the Safaricom Daraja portal (or Safaricom support ticket) for the affected shortcode(s).
      2. Because the backend validates against a single `MPESA_C2B_WEBHOOK_SECRET` value (`verifyC2bWebhookAuth`), coordinate the cutover window when Safaricom switches to `<NEW_SECRET>` — either switch `MPESA_C2B_WEBHOOK_SECRET=<NEW_SECRET>` and restart the backend in lockstep with Safaricom's update, or place a temporary reverse-proxy rewrite mapping `/api/c2b/(validation|confirmation)/<NEW_SECRET>` (or `<OLD_SECRET>`) during switchover before retiring the old secret.
  
> [!NOTE]
> **In-Memory Rate Limiter Caveat**: If Redis is temporarily unreachable or offline, the endpoint automatically fails closed using a local in-memory Map fallback enforcing 30 req/min/IP. In multi-instance or load-balanced environments with multiple Node.js worker processes, each worker enforces this limit independently while Redis is disconnected. Once Redis reconnects, rate tracking resumes globally across all cluster nodes.

### Frontend (`frontend/.env` or build environment)
- **`VITE_PUBLIC_APP_URL`**:
  - Example: `https://app.zana.pos` (or `https://pos.yourstore.com`)
  - **Purpose**: Defines the public base domain used to construct customer-facing receipt verification URLs: `${VITE_PUBLIC_APP_URL}/r/${receiptToken}`.
  - **Build-Time Inlining Requirement**:
    - Vite bundles static client-side single-page applications. Any client-accessible variable prefixed with `VITE_` is statically replaced during the build step (`npm run build` / `vite build`).
    - It **must** be set in the build environment before running `vite build`; setting it as a server runtime environment variable after the bundle is compiled has no effect on pre-built assets.
  - **Where to Configure**:
    1. **Local and Staging Files**:
       - In `frontend/.env.production` (or `frontend/.env.local`):
         ```bash
         VITE_PUBLIC_APP_URL=https://app.zana.pos
         ```
    2. **Cloud Hosting Providers (Render, Vercel, Netlify, Cloudflare Pages)**:
       - Set `VITE_PUBLIC_APP_URL` in the provider's Environment Variables dashboard for the Frontend Static Site / Web Service before triggering the deployment build.
    3. **Docker Multi-Stage Builds**:
       - Pass as a build argument in `Dockerfile`:
         ```dockerfile
         ARG VITE_PUBLIC_APP_URL
         ENV VITE_PUBLIC_APP_URL=$VITE_PUBLIC_APP_URL
         RUN npm run build
         ```
       - Command-line invocation:
         ```bash
         docker build --build-arg VITE_PUBLIC_APP_URL=https://app.zana.pos -t zana-pos-frontend .
         ```
    4. **CI/CD Pipelines (GitHub Actions, GitLab CI)**:
       - Export `VITE_PUBLIC_APP_URL` as an environment variable in the workflow step executing `npm run build`.
  - **Fallback Behavior**:
    - If `VITE_PUBLIC_APP_URL` is omitted or empty at build time, the frontend defaults to `''`.
    - `buildReceipt` automatically suppresses the receipt QR code cleanly without throwing errors or leaving broken image placeholders on thermal or browser receipts.
    - An explanatory warning badge is displayed in the **Settings > Receipt & Printer** tab to guide store administrators.

---

## 3. Reverse Proxy & Network Routing Rules

### Frontend Route (`/r/*`)
- The single-page app route `/r/:token` must be publicly accessible.
- Reverse proxies (Nginx, Caddy, Cloudflare, AWS CloudFront) must route `/r/*` directly to `index.html` without requiring any HTTP Basic Auth or session verification headers.

### Public Backend API (`/api/public/*`)
- `GET /api/public/receipts/:token` is unauthenticated and must **bypass** all JWT, Bearer token, and session auth middleware.
- The controller automatically sets strict privacy headers:
  ```http
  Cache-Control: no-store
  X-Robots-Tag: noindex
  ```
- Public receipt payloads are scrubbed of all PII: customer details, phone numbers, email addresses, cashier names, internal database IDs, and `receiptTokenHash` are never sent across the wire.

---

## 4. Post-Deploy Smoke Test Checklist

Execute these 7 end-to-end verification steps in staging or production immediately after deployment:

1. **Make a Sale**:
   - Complete a cash transaction in `CashierDashboard` or quick sale in `POSModal`.
   - Verify sale persists with a valid `receiptNumber` (`R-XXXX-NNNNNN`), `receiptTokenHash`, `cashierName`, and tax/change snapshots.
2. **Print Thermal/Browser Receipt**:
   - Inspect printed output (80mm or 58mm):
     - Header: Store name (bold caps), branch line, Tel & PIN line.
     - Title: Bold `SALES RECEIPT`.
     - Meta: Monospace invoice number, date, cashier, customer, payment.
     - Table: Column headers (`ITEM | QTY | UNIT PRICE | TOTAL`), bold item names with `qty × unitPrice` sub-line.
     - Totals: Subtotal, VAT/Tax line, dark highlighted TOTAL block, Amount Received, bold Change Due.
     - Footer: Tagline, receipt number (`Receipt No: R-XXXX-NNNNNN`), and QR code with scan caption.
3. **Scan Public QR Code**:
   - Scan the printed QR code with a smartphone camera.
   - Verify browser opens `{PUBLIC_APP_URL}/r/{token}` displaying the digital receipt.
   - Verify that customer name, phone number, and cashier name are **not visible** on the public view.
4. **Reprint Stored Sale**:
   - Open `Sales` or `MySales` and trigger reprint of a previous transaction.
   - Verify output includes the bold badge `DUPLICATE COPY`.
   - If locally stored `receiptToken` is absent, verify QR code is cleanly omitted without blank spaces or broken images.
5. **Offline Sale & Sync**:
   - Disconnect network connectivity (or toggle Chrome DevTools Offline mode).
   - Complete a cash sale: verify amber "OFFLINE SALE · PENDING SYNC" badge prints with client-generated receipt number `R-XXXX-NNNNNN`.
   - Reconnect network: verify sale syncs via `salesSync`, receives server invoice number, and maps locally in IndexedDB `syncMappings`.
6. **Credit Note (Returns)**:
   - Navigate to `SalesReturns.jsx` and issue an itemized return.
   - Click "Print Credit Note": verify thermal output prints `CREDIT NOTE`, references the original invoice number, displays negative item amounts and line totals, shows refund method (e.g. `Cash Refund`), and omits the QR code.
7. **A4 Invoice PDF**:
   - Open `Invoices.jsx` and download/view PDF invoice:
     - With `vatRegistered = false`: verify header title is `INVOICE`.
     - With `vatRegistered = true` and a valid KRA PIN in settings: verify header title is `TAX INVOICE`.

---

## 5. Rollback Plan

If a rollback is required, execute down migrations in reverse order:

```bash
cd backend

# 1. Rollback auto print receipt setting
npx sequelize-cli db:migrate:undo

# 2. Rollback credit note sequences and credit notes
npx sequelize-cli db:migrate:undo

# 3. Rollback VAT registered setting
npx sequelize-cli db:migrate:undo

# 4. Rollback public receipt token hash
npx sequelize-cli db:migrate:undo

# 5. Rollback receipt fields and settings columns
npx sequelize-cli db:migrate:undo

# 6. Rollback invoice sequences table
npx sequelize-cli db:migrate:undo
```

### Rollback Caveats
- If any sales were recorded using the new `receiptNumber` format, dropping the column will not destroy sales transactions (`id` and `invoiceNumber` remain preserved).
- Offline queued transactions synced during deployment will have recorded `receiptNumber` mappings in their local IndexedDB. Reverting backend validation will fall back gracefully to invoice numbering.

---

## 6. Known Limitations (Customer Credit & Receivables Release)

- **Role Permission Matrix vs. Frontend UI Controls:** Changes made in **Settings → Role Permissions** immediately update backend enforcement and invalidate the Redis permission cache, but the frontend currently renders controls based on the static default role list (`frontend/src/constants/roles.js`). Granting `credit.sale` to the `cashier` role therefore authorizes backend requests immediately, but does **not** enable the POS `Credit` button for cashiers until frontend permission hydration ships.
- **Manager `/pos` Route:** Store managers do not have a `/pos` route by design; POS credit sales are rung up by administrators/org admins (or authorized POS roles once permission hydration ships).
- **Deferred Credit Operations:** Bad-debt write-off (`credit.writeoff`), prepaid balance refund, and repayment reversal are **not** included in this release and will ship separately.

---

## 7. Ingress and Proxy (C2B Webhooks)

- **Secret-Path Exposure in Access Logs:** The C2B webhook secret is carried in the request path (`/api/c2b/validation/<secret>` and `/api/c2b/confirmation/<secret>`). Reverse proxies, CDNs, and load balancers (Nginx, Cloudflare, Render, ALB, etc.) log request paths by default — restrict access to ingress/CDN access logs and configure path redaction for `/api/c2b/(validation|confirmation)/.*` where supported.
- **`trust proxy` & Real Client IP (`MPESA_C2B_IP_ALLOWLIST`):** Configure Express `trust proxy` (`TRUST_PROXY` hop count, default `1`) to match the exact number of trusted proxies/CDNs in front of the backend. If misconfigured, `MPESA_C2B_IP_ALLOWLIST` and C2B rate limiters will either see the proxy's internal IP (blocking legitimate callbacks) or trust spoofable `X-Forwarded-For` headers.
- **Safaricom Egress IPs (Do Not Invent a List):** Always obtain the authoritative Safaricom Daraja callback egress IPs/CIDRs directly from Safaricom's official documentation, Daraja portal, or support for your target environment before setting `MPESA_C2B_IP_ALLOWLIST`. Do not hardcode or guess an unverified IP list.
- **Sandbox vs. Production URL Registration:** Daraja **sandbox** permits re-registering `ValidationURL` and `ConfirmationURL` repeatedly on test shortcodes, making it safe to test legacy and secret paths in sequence. Daraja **production** may allow only a **single registration per live shortcode**, where subsequent changes require Safaricom portal/support intervention — verify the exact HTTPS secret URLs in sandbox first and keep `MPESA_C2B_WEBHOOK_SECRET` stable across production deploys.

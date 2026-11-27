# Customer Credit & Accounts Receivable Specification

## Foundation, Receivable Integrity & Hardening Specification

This document defines the system-wide architecture, invariants, refund/cancellation rules, and historical data rules for the Customer Credit Management and Accounts Receivable subsystem in Zabi POS.

---

## 1. Core Architectural Invariants

### 1.1 Organization-Wide Credit Accounts
- A customer credit account is organization-scoped.
- Exactly one `CustomerCreditAccount` exists per `(organizationId, customerId)`.
- All authorized branches within the organization share access to the customer's account and evaluate against the shared credit limit and balance.
- The `originatingShopId` is purely informational and records where the account was initially opened. It does not restrict subsequent transactions at other branches.

### 1.2 Immutable Double-Entry Ledger
- `CustomerCreditLedgerEntries` is strictly append-only.
- All monetary operations affect receivables through explicit debit and credit entries in integer minor units (cents):
  - **`CREDIT_SALE` (Debit)**: Increases customer receivable (`debitAmount > 0`, `creditAmount = 0.00`).
  - **`REPAYMENT` (Credit)**: Reduces customer receivable (`creditAmount > 0`, `debitAmount = 0.00`).
  - **`REFUND_CREDIT` (Credit)**: Reduces customer receivable on credit/split sale returns or cancellations (`creditAmount > 0`, `debitAmount = 0.00`).
  - **`ADJUSTMENT` (Credit or Debit)**: Compensating double-entry adjustments.
- Invariant: `runningBalance = previousBalance + debitAmount - creditAmount`.
- In-place row updates and row deletions are forbidden by model lifecycle hooks (`beforeUpdate`, `beforeDestroy`, `beforeBulkUpdate`, `beforeBulkDestroy`) and production DB runtime privileges (`SELECT, INSERT` only on `CustomerCreditLedgerEntries`).
- Any correction or reversal must be recorded as a new compensating ledger entry.

---

## 2. Payment Allocation Invariants

`CustomerCreditService.allocateRepaymentFIFO` enforces the following transactional invariants within an explicit database transaction:

1. **Capacity Limit**: Cumulative allocations against a `CustomerCreditPayment` cannot exceed `payment.amount` (`allocatedAmount + unallocatedAmount === amount`).
2. **Debt Ceiling**: Cumulative allocations against a `Sale` cannot exceed the sale's outstanding balance (`amountDue`).
3. **Tenant & Branch Consistency**: `CustomerCreditPayment`, `Sale`, `Customer`, and `CustomerCreditAccount` must belong to the exact same `organizationId`, and candidate invoices are restricted to `authorizedShopIds` derived strictly from `req.authz`.
4. **Customer Identity**: The `CustomerCreditPayment` and the `Sale` must belong to the exact same `customerId`.
5. **Reversal Protection**: A payment with `status: 'reversed'` cannot receive allocations (`409 CREDIT_PAYMENT_NOT_ALLOCATABLE`).
6. **Concurrency & Pessimistic Locking**: Allocation acquires pessimistic row locks (`FOR UPDATE`) in strict order:
   - `CustomerCreditAccount` first (per-customer mutex),
   - `CustomerCreditPayment`,
   - Target `Sale` row(s) ordered by `createdAt ASC, id ASC`.

---

## 3. Historical Data Protection & Credit-Sale Classification

### 3.1 The Historical NULL Invariant
1. **Meaning of NULL**: `amountPaid IS NULL` or `amountDue IS NULL` on historical sales indicates that the transaction was processed prior to the accounts receivable breakdown subsystem.
2. **Never Treat as Zero**: Code, reporting queries, refund/cancellation paths, and receivable aggregations must **NEVER** interpret `amountPaid IS NULL` as `0.00` paid or compute `amountDue = total - COALESCE(amountPaid, 0.00)`.
3. **No Automatic Rewrites**: Historical sales must never be backfilled with fabricated payment breakdown rows, and legacy `NULL` sales remain on the standard non-credit refund/cancel path.

### 3.2 Canonical Credit-Sale Eligibility (`buildCreditSaleBaseWhere`)
A `Sale` is eligible as a customer credit invoice if and only if **all** of the following hold:
- `shopId` is within the caller's authorized organization/branch scope.
- `status != 'cancelled'` and `fulfillmentStatus` is `NULL` or `!= 'failed'`.
- `saleStatus` is **not** in `('cancelled', 'refunded', 'failed')`; `saleStatus IN ('partially_refunded', 'partial_refund')` is **included when `amountDue > 0`** so remaining debt on partially refunded invoices stays visible, allocatable, and aged.
- `amountDue IS NOT NULL` and `amountPaid IS NOT NULL`.
- `paymentMethod IN ('credit', 'split')` **and** `creditApprovedBy` is non-null and non-empty (`creditDueDate` alone never classifies a sale as credit).

---

## 4. Credit & Split Sale Refund and Cancellation Integrity (D1)

### 4.1 Receivable-First Split Formula (Integer Cents)
Let `R` be the refund (or remaining unrefunded cancellation) amount in integer cents:
1. **`Part 1` (Receivable Reduction):**
   `Part 1 = min(R, sale.amountDue, max(0, account.currentBalance))` (never negative).
   - Reduces `sale.amountDue` by `Part 1`.
   - Posts an immutable `REFUND_CREDIT` ledger entry (`creditAmount = Part 1`, deterministic idempotency key derived from `organizationId + saleId + refundIdempotencyKey/refundIds`) and reduces `account.currentBalance` by `Part 1`.
   - Creates **zero** `SalePayment` rows (never causes a cash drawer or M-Pesa outflow).
2. **`Part 2` (Real Money Paid Reversal):**
   `Part 2 = R - Part 1`.
   - Funded strictly from verified money actually paid on the invoice in deterministic two-tier **LIFO** order:
     1. Completed `CustomerCreditPaymentAllocation` rows (`payment.paidAt DESC, allocation.createdAt DESC, allocation.id DESC`), using the repayment's real method (`cash` or `mpesa`) and recording `refundReversals` + `totalRefundedFromPaymentCents` in `CustomerCreditPayment.metadata`.
     2. Initial completed positive non-`'credit'` `SalePayment` legs (`paidAt DESC, id DESC`).
   - Each `(sale, source)` is capped at `grossSourceCents - alreadyReversedCents`. If `Part 2` exceeds verified remaining paid sources, fails closed with `409 REFUND_EXCEEDS_PAID_AMOUNT`. Never falls back to `'cash'`.
   - Creates negative `SalePayment` rows per original real method. Non-cash reversals (`mpesa`, `mobile_money`, `card`) are bookkeeping-only and flagged `manualPayoutRequired: true` (`manualPayoutStatus: 'pending'`) for operator verification and disbursement.

### 4.2 Fail-Closed Preconditions & Lock Order
- **Lock Order**: Unlocked pre-read of `Sale` (plus `Shop` and `SystemSettings` outside `t`) -> open transaction `t` -> lock `CustomerCreditAccount` (`FOR UPDATE`) -> lock `Sale` (`FOR UPDATE`) -> re-verify `customerId` and `organizationId` unchanged -> `LOCK.SHARE` current reads on ledger & allocations -> lock `Inventory` (`productId ASC`) -> lock `Customer`.
- **Ledger Consistency Check**: Requires exactly one `CREDIT_SALE` entry (`409 CREDIT_LEDGER_ENTRY_MISSING` if absent) and verifies `sale.amountDue === CREDIT_SALE.debitAmount - sum(REFUND_CREDIT) - sum(allocations)` in integer cents (`409 CREDIT_LEDGER_SALE_DISCREPANCY` on mismatch).
- **Unallocated Repayments Guard**: After locking `CustomerCreditAccount`, runs a plain aggregate (`COUNT`, `SUM(unallocatedAmount)`) on completed `CustomerCreditPayment` rows with **no payment row lock**. Rejects with `409 UNALLOCATED_REPAYMENTS_PRESENT` (instructing an organisation-wide manager or owner to allocate first) **only** when the credit-backed sale being refunded or cancelled still has open receivable balance (`amountDue > 0`, where a receivable reduction is possible) **and** unallocated completed repayments exist (`unallocatedAmount > 0`). Settled invoices (`amountDue = 0`) and prepaid customers are not blocked.
- **Account & Customer Statuses**: Debt-reducing refunds and cancellations are permitted across all account statuses (`active`, `suspended`, `closed`) and for deactivated customers (`customer.active === false`) without auto-changing `account.status`.

### 4.3 Multi-Item Refund Storage & Non-Zeroing Cancellation
- **`SaleRefund` & `CreditNote` Storage**: `SaleRefunds.refundMethod` includes `'credit'` (no `'split'`). A `SaleRefund` row sets `refundMethod = 'credit'` **only** when its entire line amount is credit-funded (`realPortionCents === 0`); otherwise it uses the dominant real method and stores `{ creditPortion, realPortion, method, realMethods, manualPayoutRequired }` in `SaleRefund.metadata`. Totals breakdown (`creditReduced`, `returnedToCustomer`, `manualPayoutRequired`, `manualPayoutAmount`) is stored in `CreditNote.metadata.breakdown`.
- **Cancellation**: Cancelling or deleting a credit/split sale (`PUT /api/sales/:id`, `DELETE /api/sales/:id`, `reverseSaleFinancialsIfNeeded`) reverses open receivable via `REFUND_CREDIT`, reverses paid money via negative `SalePayment` rows **without zeroing `sale.amountPaid`**, sets `amountDue = 0`, `paymentStatus = 'completed'`, and `saleStatus = 'cancelled'`, and records `metadata.creditReceivableReversal`. Direct status mutation via `EnhancedSaleService.updateSaleStatus` is blocked (`409 CREDIT_SALE_DIRECT_STATUS_BYPASS_FORBIDDEN`).

---

## 6. Repayments, Prepayments, Lifecycle Guards & Validation Rules (Phase 3)

### 6.1 Overpayment as Prepaid Credit (D2)
- Cash (`POST /api/customers/:customerId/credit-account/repayments`) and verified M-Pesa C2B (`POST .../mpesa/:transactionId/claim`) repayments accept amounts above the current outstanding debt.
- The portion up to `max(0, currentBalance)` clears outstanding receivables and the excess pushes `account.currentBalance` negative (labeled **Prepaid credit** in DTOs, receipts, UI, statements, and overview reports). Full verified M-Pesa amounts are claimed rather than leaving receipts stranded.
- `availableCredit = max(0, creditLimit - currentBalance)` includes any prepaid credit, and `applyCreditSaleTransaction` automatically allocates unallocated completed repayments in FIFO order when a new credit invoice is created, keeping `sale.amountDue === CREDIT_SALE - REFUND_CREDIT - allocations`.

### 6.2 Automatic FIFO Allocation & Manual Replay
- Both cash and M-Pesa repayments execute FIFO invoice allocation inside the same database transaction across the actor's authorized active branches so settled invoices leave overdue ageing immediately.
- `POST /api/customers/:customerId/credit-account/repayments/:paymentId/allocate` remains available and idempotent for unallocated leftovers (e.g., repayments recorded while another branch holds open invoices, or prepaid leftovers).

### 6.3 Suspended/Closed/Deactivated Repayments & Customer Deletion Guards (D3 & D4)
- Repayments (cash and M-Pesa) are accepted for `suspended` and `closed` accounts and deactivated customers (`customer.active === false`) without altering `account.status`; issuing new credit sales remains blocked (`CREDIT_ACCOUNT_SUSPENDED`, `CREDIT_ACCOUNT_CLOSED`, `CUSTOMER_INACTIVE`).
- Closing an account (`status: 'closed'`) fails with `409 ACCOUNT_HAS_NON_ZERO_BALANCE` while `currentBalance !== 0` (positive debt or negative prepaid credit) or `outstandingSaleCount > 0`.
- Soft-deleting or deactivating a customer (`DELETE /api/customers/:id`, `PUT /api/customers/:id` with `active: false`) fails with `409 CUSTOMER_HAS_CREDIT_OBLIGATIONS` while `currentBalance !== 0` or open credit invoices exist.

### 6.4 Strict Validation & Primary-Key Ledger Ordering
- `creditLimit` requires a non-negative decimal with at most 2 decimal places (`<= 99,999,999.99`, matching `DECIMAL(10,2)`), rejecting booleans, hex/scientific notation strings, and >2 decimals.
- `paymentTermsDays` requires an integer `1..365` (`INVALID_PAYMENT_TERMS_DAYS`), editable via `PATCH`/`POST /api/customers/:customerId/credit-account/terms` (`credit.limit.manage`).
- Customer credit statements order ledger entries strictly by primary key `id ASC` so `runningBalance` sequences remain exact even when timestamps collide.

---

## 5. Defense-in-Depth Security Model & M-Pesa C2B Hardening

1. **Application Layer**:
   - `CustomerCreditPaymentAllocation.validateAllocationInvariants` validates relational consistency, customer identity, tenant bounds, and status before persistence.
   - `CustomerCreditLedgerEntry` hooks reject all instance and bulk updates and deletions.
2. **Safaricom C2B Webhook & Claim Hardening (Phase 2)**:
   - **Authenticated Callback Paths**: All C2B validation and confirmation endpoints (`/api/c2b`, `/api/mpesa/c2b`, `/api/payments/c2b`) verify a high-entropy URL path secret (`MPESA_C2B_WEBHOOK_SECRET`, >= 32 chars) using constant-time SHA-256 digest comparison (`crypto.timingSafeEqual`). Production Daraja registrations should use `/api/c2b/validation/<secret>` and `/api/c2b/confirmation/<secret>` to avoid `"mpesa"` / `"safaricom"` URL keyword rejection. Unauthenticated legacy paths fail closed (`401`) unless `MPESA_C2B_ALLOW_LEGACY_UNAUTHENTICATED_PATHS=true` with a future `MPESA_C2B_LEGACY_DEPRECATION_DATE`.
   - **Network & Rate Controls**: Supports optional source IP/CIDR allowlisting (`MPESA_C2B_IP_ALLOWLIST`) and dedicated distributed rate limiting (`MPESA_C2B_RATE_LIMIT_PER_MIN`).
   - **Zero-PII & Zero-Secret Logging**: Request and access logs redact `/c2b/(validation|confirmation)/<secret>` URL tokens and all M-Pesa PII fields (`MSISDN`, `FirstName`, `MiddleName`, `LastName`, `BillRefNumber`, `OrgAccountBalance`).
   - **Claim Phone Verification & Manager Override**: Claiming a confirmed M-Pesa C2B receipt requires sender MSISDN match against `customer.phone` (supporting both normalized `254XXXXXXXXX` and Daraja C2B v2 64-char SHA-256 hashed MSISDN stored lossless in `rawPayload.MSISDN`) **or** an explicit manager override reason (`overrideReason` >= 5 chars, manager authorization required) persisted in `CustomerCreditPayment.metadata`, `CustomerCreditLedgerEntry.metadata`, and `ActivityLog.details`.
   - **Pre-Claim Daraja Verification**: Optional Daraja Transaction Status API verification (`MPESA_C2B_VERIFY_TRANSACTION_STATUS=true`, off by default) queries Safaricom synchronously (`ResponseCode: '0'`) before claim (full `ResultParameters` arrive asynchronously at `MPESA_TRANSACTION_STATUS_RESULT_URL` in live Daraja).
3. **Service Layer**:
   - Atomic transactions with deterministic pessimistic row lock ordering guarantee isolation and deadlock-free concurrency.
4. **Database Engine & Startup Layer**:
   - Foreign key constraints ensure entity existence; unique indexes on `idempotencyKey` prevent duplicate mutations.
   - `scripts/provisionDatabaseAccounts.js` grants runtime accounts `SELECT, INSERT` only on `CustomerCreditLedgerEntries` (`UPDATE` and `DELETE` revoked) and preserves existing passwords on re-runs unless `--rotate-passwords` / `ROTATE_DB_PASSWORDS=true` is passed.
   - In production (`NODE_ENV=production`), `verifyRuntimeLedgerImmutabilityGrants` runs `SHOW GRANTS FOR CURRENT_USER()` on startup controlled by `CREDIT_LEDGER_GRANT_CHECK_MODE` (`'warn'` default logs violations at error level and continues; `'enforce'` fails fast before listening if the runtime DB user holds global, schema-wide, or ledger `UPDATE`/`DELETE` privileges).

---

## 7. Reporting Separation, Portfolio Permissions & Performance Controls (Phase 4)

### 7.1 Cashier, Sales & Z-Report Cash vs Credit Separation
- `backend/src/utils/salesCashCreditSummary.js` aggregates realized sales and repayments using integer-cent math so `GET /api/sales/cashier-stats`, `GET /api/sales/statistics`, and `GET /api/reports/sales-summary` (`kpis` and `zReport`) cleanly separate:
  - `salesIssued`: net invoiced revenue after processed refunds
  - `creditIssued`: net receivable portion issued (`CREDIT_SALE` less credit-portion refunds)
  - `collectedFromSales` / `cashCollectedFromSales`: actual real money collected at checkout (`Sale` initial real payments less real-money refunds; never inflated by unpaid credit and never double-counted by later allocated debt repayments)
  - `creditRepaymentsCollected` (`{ cash, mpesa, other, total }`): completed `CustomerCreditPayment` collections within the period/shop/actor scope
  - `totalCashCollected` and `totalCollected`: actual till & M-Pesa money received (`collectedFromSales + creditRepaymentsCollected`)

### 7.2 Least-Privilege Receivables Reporting (`credit.report.view`)
- Portfolio receivables reports (`GET /api/customers/credit/overview` and `GET /api/customers/credit/ageing`) require **`credit.report.view`** (seeded & migrated for `admin`, `manager`, and `org_admin`; withheld from `cashier` and `employee`).
- Cashiers retain `credit.view` for single-customer POS balance lookups (`GET /api/customers/:customerId/credit-account`).
- Frontend `Customers` page gates `CustomerReceivablesOverview` with `usePermissions().hasPermission('credit.report.view')`, and `PaymentModal` / `CashierDashboard` check `hasPermission('credit.sale')` instead of hardcoded role strings.

### 7.3 Query Performance, Indexing & PII Protection
- `CustomerCreditService.getReceivablesOverview` computes org-wide latest ledger running balances using grouped SQL `MAX(id) GROUP BY creditAccountId` instead of loading historical ledger entries into Node memory.
- Added composite index `idx_sales_shop_customer_payment` on `Sales(shopId, customerId, paymentStatus)` (`20261127090500-add-sales-shop-customer-payment-index.js`).
- Added configurable distributed rate limiting (`CREDIT_REPORT_RATE_LIMIT_PER_MIN`, default `60/min`) on `/credit/overview`, `/credit/ageing`, and `/:customerId/credit-account/statement`.
- C2B cashier lookup endpoints (`GET /api/mpesa/c2b/payments/unclaimed` and `/lookup/:code`) mask `msisdn` via `mpesaService.maskMsisdn` before returning responses.

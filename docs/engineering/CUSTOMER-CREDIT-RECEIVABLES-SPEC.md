# Customer Credit & Accounts Receivable Specification

## Stage 1 & 1.1 Foundation & Hardening Baseline

This document defines the system-wide architecture, invariants, and historical data rules for the Customer Credit Management and Accounts Receivable subsystem in Zabi POS.

---

## 1. Core Architectural Invariants

### 1.1 Organization-Wide Credit Accounts
- A customer credit account is organization-scoped.
- Exactly one `CustomerCreditAccount` exists per `(organizationId, customerId)`.
- All authorized branches within the organization share access to the customer's account and evaluate against the shared credit limit and balance.
- The `originatingShopId` is purely informational and records where the account was initially opened. It does not restrict subsequent transactions at other branches.

### 1.2 Immutable Double-Entry Ledger
- `CustomerCreditLedgerEntries` is strictly append-only.
- All monetary operations affect receivables through explicit debit and credit entries:
  - **Credit Sale (Debit)**: Increases customer debt (`debitAmount > 0`, `creditAmount = 0.00`).
  - **Repayment (Credit)**: Reduces customer debt (`creditAmount > 0`, `debitAmount = 0.00`).
  - **Adjustment / Refund (Credit or Debit)**: Compensating double-entry adjustments.
- Invariant: `runningBalance = previousBalance + debitAmount - creditAmount`.
- In-place row updates and row deletions are forbidden by model lifecycle hooks (`beforeUpdate`, `beforeDestroy`, `beforeBulkUpdate`, `beforeBulkDestroy`).
- Any correction or reversal must be recorded as a new compensating ledger entry.

---

## 2. Payment Allocation Invariants (Stage 2 Service Layer Contract)

In Stage 2, the `CustomerCreditService` must enforce the following transactional invariants within an explicit database transaction:

1. **Capacity Limit**: Cumulative allocations against a `CustomerCreditPayment` cannot exceed the payment's `amount`.
   - `allocatedAmount + payment.allocatedAmount <= payment.amount`.
2. **Debt Ceiling**: Cumulative allocations against a `Sale` cannot exceed the sale's outstanding balance (`amountDue`).
   - `allocatedAmount <= sale.amountDue`.
3. **Tenant Consistency**: `CustomerCreditPayment`, `Sale`, `Customer`, and `CustomerCreditAccount` must belong to the exact same `organizationId`. Cross-tenant allocation is strictly rejected.
4. **Customer Identity**: The `CustomerCreditPayment` and the `Sale` must belong to the exact same `customerId`. A payment received from Customer A cannot be allocated to a sale issued to Customer B.
5. **Reversal Protection**: A payment with `status: 'reversed'` cannot receive new allocations. If a payment is reversed, its existing allocations must be unwound through compensating transactions.
6. **Concurrency & Pessimistic Locking**: All allocation workflows must acquire pessimistic row locks (`SELECT ... FOR UPDATE` / `t.LOCK.UPDATE`) on:
   - The `CustomerCreditAccount` row.
   - The `CustomerCreditPayment` row.
   - The target `Sale` row(s).
   This serializes concurrent allocation requests and prevents overdrafts, double-allocations, or race conditions.

---

## 3. Historical Data Protection Rule (The NULL Rule)

When Stage 1 migrations execute, the columns `amountPaid`, `amountDue`, `creditDueDate`, and `creditApprovedBy` are added as nullable columns to the `Sales` table, and `paymentStatus` defaults to `'completed'`.

### The Historical NULL Invariant:
1. **Meaning of NULL**: `amountPaid IS NULL` on historical sales indicates that the transaction was processed prior to the introduction of the accounts receivable breakdown subsystem.
2. **Never Treat as Zero**: Code, reporting queries, and receivable aggregations must **NEVER** interpret `amountPaid IS NULL` as `0.00` paid or compute `amountDue = total - COALESCE(amountPaid, 0.00)`.
3. **No Fabricated Debt**: Treating `amountPaid IS NULL` as zero would falsely mark all historical cash and M-Pesa sales (including 87 legacy demo/seed sales) as unpaid customer debt.
4. **No Automatic Rewrites**: Historical sales must not be backfilled or rewritten with fabricated payment breakdown rows.
5. **Receivables Classification**: A sale is classified as an accounts receivable credit sale **ONLY IF**:
   - `sale.paymentMethod === 'credit'`, OR
   - `sale.paymentStatus IN ('unpaid', 'partially_paid')`, OR
   - `sale.amountDue IS NOT NULL AND sale.amountDue > 0`.

---

## 4. Defense-in-Depth Security Model

1. **Application Layer**:
   - `CustomerCreditPaymentAllocation.validateAllocationInvariants` validates relational consistency, customer identity, tenant bounds, and status before persistence.
   - `CustomerCreditLedgerEntry` hooks reject all instance and bulk updates and deletions.
2. **Service Layer (Stage 2)**:
   - Atomic transactions with pessimistic row locks guarantee isolation and concurrency safety.
3. **Database Engine Layer**:
   - Foreign key constraints ensure entity existence.
   - Unique indexes on `idempotencyKey` prevent duplicate submissions.
   - Production database administrators should enforce least-privilege permissions by granting only `SELECT` and `INSERT` (revoking `UPDATE` and `DELETE`) on `CustomerCreditLedgerEntries` for application service accounts.

---
name: pos-transaction-integrity
description: Analyze and test POS sale, payment, refund, credit, inventory and financial consistency.
---

# POS integrity workflow

Trace the entire lifecycle from client request to API validation, database transaction, inventory movement, payment records, receipt and reporting.

Check server-side price/discount/tax calculation, quantity bounds, transaction atomicity, isolation level, row locking or concurrency strategy, idempotency keys, duplicate requests, callback retries, partial failures, rollback and reconciliation.

Test cases should include duplicate submission, concurrent checkout, insufficient stock, payment timeout, callback duplication, partial payment, credit balance, refund/reversal and failure between writes.

Never use live payment credentials or real customer data. Never modify transaction logic or run state-changing tests without explicit approval. Confirm financial invariants from source and tests rather than assumptions.

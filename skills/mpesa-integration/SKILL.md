---
name: mpesa-integration
description: Review Safaricom Daraja payment initiation, callbacks, idempotency and reconciliation.
---

# M-Pesa integration workflow

Trace credential ownership, token acquisition, STK/request initiation, merchant/request references, callback URL handling, signature or authenticity checks available in the integration, amount/phone/account correlation, status transitions, retries, timeout handling and reconciliation.

Treat callback payloads as untrusted input until verified and correlated. Enforce shop-specific credential isolation. Make callback processing idempotent and prevent replay/duplicate settlement. Separate provider acceptance from confirmed payment completion.

Use sandbox credentials and controlled test numbers only. Do not initiate real payments, expose credentials or alter callback endpoints without explicit approval.

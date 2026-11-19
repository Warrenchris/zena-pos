---
name: security-audit
description: Conduct authorized read-only security reviews and controlled test planning for web applications and APIs.
---

# Security audit workflow

Scope and authorization must be explicit. Use only systems and accounts the user controls and non-production data.

Review authentication, session/token validation, authorization, object ownership, tenant isolation, parameter tampering, injection, XSS, CSRF, SSRF, upload validation, rate limiting, secrets, logging, dependency risk and webhook trust.

For each finding report: ID, severity, affected component, evidence, preconditions, impact, safe reproduction steps, remediation and regression test.

Do not access real customer records, exfiltrate data, persist access, disrupt availability, change roles, rotate credentials or modify code. Stop if testing would affect production or third parties. Findings and plans are read-only unless implementation is separately approved.

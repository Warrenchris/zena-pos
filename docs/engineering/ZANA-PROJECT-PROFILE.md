# Zana POS Project Engineering Profile

Version: 1.0
Applies to: Zana POS repository only.
Read with the root AGENTS.md. This profile supplements, and does not override, the universal approval-first constitution.

## Product and business domains

Zana POS is a business operations platform for African SMEs covering point of sale, inventory, purchasing, suppliers, customers/CRM, financial operations, reporting, AI-assisted insights and multi-tenant SaaS administration. Support for local currencies, shop/branch workflows and mobile use is part of the product context. Verify each feature's current implementation before describing it as shipped.

## Verified repository architecture

- Root orchestration: Docker Compose and root npm scripts.
- Backend: Node.js (backend package engine >=20), Express 5, Sequelize 6 and MySQL 8.
- Frontend: React 18, Vite, TypeScript/JavaScript and Tailwind CSS.
- AI service: Python FastAPI. CI currently installs from ai_service/requirements.txt and runs pytest when tests exist; Poetry metadata also exists in pyproject.toml. Treat this as a dependency-source alignment issue; do not change it without approval.
- Mobile: Capacitor 8 Android shell with a local Bluetooth printer plugin. Verify Android toolchain requirements from Gradle and package configuration before assuming a Node version.
- Infrastructure: Docker Compose, Redis and GitHub Actions.
- CI workflows: .github/workflows/backend-ci.yml, frontend-ci.yml and ai-service-ci.yml. Inspect current workflow content before relying on it.

## Runtime and commands

Do not copy runtime versions from old README text without checking manifests and CI. Backend and frontend CI currently use Node 20. Backend package declares Node >=20. AI CI currently uses Python 3.10. Mobile build requirements must be confirmed from the Android/Gradle toolchain.

Root package scripts include a destructive dev:clean command that runs docker-compose down -v --rmi all. NEVER run it without explicit approval. Inspect every npm script before invoking it. Root health script reports HTTP outcomes but may not fail the process for unhealthy services; inspect actual output and use explicit checks.

Backend verification commands defined in backend/package.json include npm test, npm run test:unit and npm run lint. Frontend CI runs ESLint, npm test and npm run build from frontend. AI CI installs requirements.txt, compiles/imports the service and runs pytest when tests exist. Dependency installation is not authorized by a test request alone.

## Core business invariants

### Tenant and access isolation
Organization and shop/branch scoping are security boundaries. Derive access from authenticated server-side membership and permissions. Never trust client-provided organizationId, shopId, owner IDs or role claims. Verify object-level access on every read/write path. Preserve legacy single-shop behavior where existing code requires it.

### POS and financial integrity
Sales, payments, stock movements, discounts, tax and balances must remain consistent. Use database transactions where operations span related records. Address concurrency, duplicate submissions, idempotency, rollback and retry behavior. Derive critical totals server-side. Never mark payment settled from a frontend-only assertion.

### M-Pesa
Shop-specific Daraja configuration must remain isolated. Protect credentials. Correlate callbacks to the initiating transaction, validate expected identifiers and amounts, handle duplicate callbacks idempotently and reconcile state transitions. Never use live payment credentials or initiate real payments during testing without explicit approval.

### Inventory and purchasing
Maintain traceable stock movements across receiving, sale, return, transfer and adjustment. Verify branch ownership, SKU/barcode uniqueness rules, concurrency and valuation assumptions before changes.

### AI service
Treat AI output as advisory unless deterministic business logic independently validates it. Do not fabricate historical facts, hide insufficient data or allow model output to directly mutate financial, payment or stock records. Validate service-to-service authentication and input boundaries.

### Printing and exports
Thermal receipt printing is protected. Do not modify printing paths, ESC/POS rendering, Bluetooth Android bridge/plugin, 58mm/80mm receipt templates, stored-sale printing behavior or the POS thermal print target without explicit specific approval. Do not assume a path name from older documentation is the current path; inspect the actual implementation.

## Protected and high-risk areas

Require a separate explicit approval before changing:
- Authentication, JWT signing/verification, authorization middleware, role/permission matrices or tenant scoping.
- Sale/payment/credit/refund/reversal flows, stock deduction and financial calculations.
- M-Pesa initiation, callbacks, reconciliation and shop credentials.
- Sequelize migrations, database constraints, production schema or data backfills.
- Thermal printing, Bluetooth plugin/native Android code and receipt templates.
- Docker volumes, deployment workflows, secrets, environment configuration or production infrastructure.

The user may authorize one specific change in these areas; that is not blanket authorization for adjacent changes.

## Design and product quality

Aim for a mature, accessible, responsive SaaS interface. Follow existing design tokens and component conventions. Prefer clear hierarchy, restrained motion, strong loading/empty/error states, keyboard accessibility and consistent dark mode. Avoid generic AI visuals, excessive gradients, heavy blur and decorative complexity. Never change business behavior as a side effect of visual work.

## Repository evidence discipline

Documentation and audit reports may be historical. Confirm findings against current source, tests, manifests and workflows. Distinguish target architecture from implemented architecture. Never state that a feature, control or security property exists solely because a document says it should.

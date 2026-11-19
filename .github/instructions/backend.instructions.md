---
applyTo: "backend/**/*.js"
---

Follow AGENTS.md and docs/engineering/ZANA-PROJECT-PROFILE.md. Preserve API contracts and server-side authorization. Validate untrusted input, scope every resource to the authenticated tenant/shop, use Sequelize transactions for related financial and inventory writes, and consider idempotency/concurrency. Migrations, auth, payments, tenant boundaries and production configuration require explicit approval. Inspect backend/package.json and current CI before selecting commands.

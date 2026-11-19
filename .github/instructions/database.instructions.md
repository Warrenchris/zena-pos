---
applyTo: "backend/**/*migration*.*,backend/**/*model*.*,backend/config/**,backend/database/**"
---

Follow AGENTS.md and docs/engineering/ZANA-PROJECT-PROFILE.md. Inspect existing schema, migration history, constraints, indexes and data assumptions before proposing changes. Never use production schema sync as migration strategy. Do not execute migrations, destructive SQL, backfills or database writes without explicit approval. Design rollback and compatibility behavior.

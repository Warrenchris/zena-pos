---
name: database-engineering
description: Review Sequelize/MySQL schema, migrations, constraints, indexes, query performance and data safety.
---

# Database engineering workflow

Inspect models, associations, migrations, dialect/version, indexes, constraints, seeders, query patterns and deployment migration commands.

For proposed schema changes document current state, target state, nullability, defaults, uniqueness, foreign keys, backfill, locking/downtime risk, compatibility with old application versions and rollback limits.

Prefer additive expand-and-contract migrations for deployed systems. Never edit already-applied migrations without an explicit repair plan. Never run migrations, destructive SQL, sync, seeders or backfills against a live database without separate explicit authorization. Preserve tenant and shop boundaries.

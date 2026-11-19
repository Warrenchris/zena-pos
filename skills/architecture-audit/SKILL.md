---
name: architecture-audit
description: Audit an application's architecture, service boundaries, dependencies and technical debt before proposing changes.
---

# Architecture audit workflow

1. Read AGENTS.md and the project profile.
2. Inspect repository tree, manifests, entry points, service boundaries, configuration and CI.
3. Trace the requested feature across UI, API, persistence, background jobs and external services.
4. Separate current implementation, documented intent and proposed target architecture.
5. Identify coupling, duplicate logic, lifecycle gaps, version conflicts, observability and operational risks.
6. Report evidence with file paths and line references where available.
7. Propose minimal options, trade-offs, migration/rollback and verification strategy.

Default output is read-only. Never edit files during an audit.

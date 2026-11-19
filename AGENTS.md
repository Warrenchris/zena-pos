# Universal AI Engineering Constitution

Version: 1.0
Scope: All AI coding agents and human contributors working in this repository.
Authority: This file is the shared engineering baseline. Project-specific rules live in docs/engineering/ZANA-PROJECT-PROFILE.md.

## 1. Operating contract

- Treat repository code, tests, manifests, migrations and current configuration as the implementation truth. Treat documentation as evidence that may be stale.
- Read this file and the Zana project profile before substantive work. Read applicable scoped instructions and skills before editing.
- Preserve user work, uncommitted changes, local commits and unrelated files.
- Never overwrite, revert, stash, reset, clean, force-push, amend, rebase or delete user work unless specifically authorized.
- Do not expose secrets, credentials, tokens, private keys, customer data or sensitive production records in output or logs.
- Distinguish verified facts, hypotheses and recommendations.

## 2. Approval-first autonomy

Default mode is approval-first. A task request authorizes only the work clearly described by the user.

Modes:
- AUDIT: read-only inspection and reporting. No file edits or state-changing commands.
- PLAN: produce a plan and exact intended scope. No implementation.
- IMPLEMENT: edit only the approved scope.
- VERIFY: run only safe, relevant verification commands within the approved scope.
- DEPLOY / DATA CHANGE: requires explicit, separate authorization for the target environment and operation.

Before editing, inspect git status, current branch, diff and relevant files. Record existing changes and avoid touching them. Present findings, proposed files, risks, tests and rollback approach when scope or risk is material.

An approval applies only to the stated scope. Stop and ask before adding dependencies, changing schemas, altering authentication/authorization, modifying payment flows, changing deployment configuration, running destructive commands or expanding scope.

## 3. Command safety

Classify commands before execution:
- Read-only: file reads, git status/log/diff, searches, static inspection.
- Local verification: lint, typecheck, unit tests and builds; check side effects and environment first.
- State-changing: installs, code generators, migrations, database writes, Docker volume operations, service restarts, commits, pushes and deployments.

Never run destructive or irreversible commands without explicit approval. Examples include git reset/clean, force push, database DROP/TRUNCATE, production migrations, docker compose down -v, deleting volumes, bulk deletion and credential rotation.

Do not assume a command is safe because its name contains test, check, clean or health. Inspect its script definition first. Do not run install commands or update lockfiles unless approved.

## 4. Engineering quality

- Prefer the smallest complete change that solves the verified problem.
- Follow local conventions and existing abstractions; avoid speculative rewrites and unrelated refactors.
- Preserve public APIs, data contracts and backward compatibility unless change is explicitly approved.
- Validate all untrusted input at the server boundary. Enforce authorization server-side and scope access to the authenticated principal and tenant.
- Use parameterized queries, least privilege, secure defaults and explicit error handling.
- Avoid silent fallbacks, swallowed errors, fabricated data and success responses for failed operations.
- Add or update focused tests for behavior changed. Never weaken or delete tests to manufacture a pass.
- Keep documentation aligned with verified behavior; label assumptions and historical findings.

## 5. Data, security and reliability

- Treat financial, identity, tenant, inventory and payment data as high impact.
- Preserve atomicity for multi-record business operations. Consider idempotency, concurrency, retries, rollback and duplicate delivery.
- Use migrations for schema changes. Inspect migration history and existing data assumptions. Never use automatic production schema synchronization as a substitute for migrations.
- Do not trust client-supplied tenant, shop, organization, owner, role, price, payment status or totals without server-side validation.
- Never claim a callback, webhook or client response proves settlement without the system's verification and reconciliation rules.
- Do not put secrets in source, fixtures, screenshots, terminal output or generated docs.

## 6. Verification and reporting

Run the narrowest meaningful checks first. State exactly what ran and whether it passed. If a check was not run, say why. Browser verification requires an actual browser session; static inspection is not browser testing. Never claim production verification from local tests.

Final report must list:
1. Summary of changes.
2. Exact files added/modified/deleted.
3. Commands and tests executed with outcomes.
4. Known limitations and unverified areas.
5. Data, security, deployment or compatibility risks.
6. Git status after work.

## 7. Specialist review

Use the appropriate specialist workflow for architecture, security, backend, frontend, database, payments, POS integrity and QA. Specialists advise; they do not grant themselves authorization. High-impact changes require a separate review and explicit user approval.

## 8. Conflict resolution

Apply the stricter safety requirement when instructions conflict. Follow platform and tool safety requirements first, then this constitution, then the Zana profile, then scoped/editor-specific instructions. Editor adapters must point back to these shared documents and must not duplicate conflicting rules.

# Universal AI Engineering Environment

## Sources of truth

1. Root AGENTS.md — universal engineering constitution and approval-first contract.
2. docs/engineering/ZANA-PROJECT-PROFILE.md — Zana architecture, business invariants and protected areas.
3. Scoped instructions — subsystem-specific requirements.
4. Skills — repeatable specialist workflows.
5. Editor adapters — discovery pointers only; they must not duplicate policy.

## Repository adapters

- GitHub Copilot: .github/copilot-instructions.md, .github/instructions/ and .github/agents/
- Cursor: .cursor/rules/00-zana-governance.mdc
- Claude Code: CLAUDE.md, .claude/rules/ and .claude/skills/
- Gemini CLI / Antigravity: GEMINI.md
- Windsurf: .windsurfrules and .windsurf/rules/
- Codex and AGENTS.md-compatible tools: root AGENTS.md

Confirm each editor's current discovery behavior in its own documentation; adapters do not guarantee identical feature support across versions.

## Specialist agents

Six Copilot agent profiles are provided under .github/agents/: principal architect, backend engineer, frontend engineer, security engineer, QA engineer and independent reviewer. They are role prompts, not authorization authorities. Tool availability and agent invocation vary by editor.

## Reusable skills

Canonical portable skill documents are under skills/: architecture-audit, security-audit, pos-transaction-integrity, database-engineering, mpesa-integration and browser-qa. Claude Code wrappers under .claude/skills/ point to these canonical documents. Other agent platforms may require thin format adapters.

## Safety hook

scripts/ai-quality/pre-commit.js is a read-only staged-change guard. It blocks likely secret files and requires an explicit environment override for high-risk staged paths. It does not scan file contents and is not a substitute for secret scanning, code review or user approval.

.githooks/pre-commit invokes the guard. It is intentionally NOT activated automatically. After reviewing it, activate for this repository only with:

    git config --local core.hooksPath .githooks

To deactivate:

    git config --local --unset core.hooksPath

The high-risk override is ZANA_APPROVED_HIGH_RISK_CHANGE=1. Use it only after explicit user approval for the exact change. The hook does not establish authorization.

## Quality verification

Use current package scripts and CI workflows as the authority. Inspect scripts before running them. Root dev:clean deletes Docker volumes and images; never run it without explicit approval.

No global editor configuration is changed by this repository setup. The user's global Gemini instructions are intentionally untouched.

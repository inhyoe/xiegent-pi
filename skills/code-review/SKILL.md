---
name: code-review
description: "Review code comprehensively."
---

# Code Review Skill

Use when the user asks for a code review or quality assessment, before merging a PR, or after a major feature.

## Steps

1. Run `git diff` to find the changed files. Scope is those files or the whole PR.
2. Delegate to the `code-reviewer` agent (Opus):

```
spawn_sub_agent(
  subagent_type="oh-my-codex:code-reviewer",
  model="opus",
  prompt="CODE REVIEW TASK

Review code changes for quality, security, and maintainability.

Scope: [git diff or specific files]

Review Checklist:
- Security vulnerabilities (OWASP Top 10)
- Code quality (complexity, duplication)
- Performance issues (N+1, inefficient algorithms)
- Best practices (naming, documentation, error handling)
- Maintainability (coupling, testability)

Output: Code review report with:
- Files reviewed count
- Issues by severity (CRITICAL, HIGH, MEDIUM, LOW)
- Specific file:line locations
- Fix recommendations
- Approval recommendation (APPROVE / REQUEST CHANGES / COMMENT)"
)
```

3. The agent checks the Checklist below and gives every issue a severity, a file:line, and a concrete fix.
4. Review independently first. See Codex consultation for optional cross-checks; verify outside findings.

## Severity and verdict

- **CRITICAL**: security vulnerability; must fix before merge.
- **HIGH**: bug or major code smell; should fix before merge.
- **MEDIUM**: minor; fix when possible.
- **LOW**: style or suggestion.

**APPROVE**: no CRITICAL or HIGH. **REQUEST CHANGES**: any CRITICAL or HIGH. **COMMENT**: only LOW/MEDIUM, nothing blocking.

## Checklist

- **Security**: no hardcoded secrets; inputs sanitized; SQL/NoSQL injection and XSS prevented; CSRF protection on state-changing operations; authentication/authorization enforced.
- **Quality**: functions < 50 lines (guideline); cyclomatic complexity < 10; nesting ≤ 4 levels; no duplicate logic; clear names.
- **Performance**: no N+1 queries; caching where it applies; no O(n²) where O(n) works; no needless re-renders (React/Vue).
- **Practices**: error handling; logging at appropriate levels; docs for public APIs; tests for critical paths; no commented-out code.
- **Intent**: choices or assumptions the author made for the user; behavior claims checked against current code, not memory or notes; one path the tests do not reach. Report the choices and the untested path under their own headings even when they are not defects.

## Output format

```
CODE REVIEW REPORT
==================

Files Reviewed: 8
Total Issues: 15

CRITICAL (0)
-----------
(none)

HIGH (3)
--------
1. src/api/auth.ts:42
   Issue: User input not sanitized before SQL query
   Risk: SQL injection vulnerability
   Fix: Use parameterized queries or ORM

MEDIUM (7)
----------
...

LOW (5)
-------
...

RECOMMENDATION: REQUEST CHANGES

Critical security issues must be addressed before merge.
```

## Codex consultation (preferred)

The agent SHOULD consult Codex for cross-validation, and never blocks when tools are missing.

- **Consult** for security-sensitive changes, complex architecture, unfamiliar code or languages, high-stakes production code.
- **Skip** for simple refactoring, well-understood patterns, time-critical reviews, small isolated changes.
- **Tools**: before the first MCP tool use, call `ToolSearch("mcp")`, then use `mcp__x__ask_codex` with `agent_role: "code-reviewer"`. If no MCP tools turn up, fall back to the `code-reviewer` agent.
- Codex calls can take up to 1 hour; weigh the review timeline.

## With other skills

```
/team "review recent auth changes and report findings"
/ralph code-review then fix all issues
/ultrawork review all files in src/
```

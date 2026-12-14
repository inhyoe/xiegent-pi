---
name: security-review
description: "Audit code for security risks."
---

# Security Review Skill

Use when the user asks for a security review or audit, and after code that handles user input, new API endpoints, authentication/authorization changes, new dependencies, or before a production deploy.

## Steps

Delegate to the `security-reviewer` agent (Opus):

```
spawn_sub_agent(
  subagent_type="oh-my-codex:security-reviewer",
  model="opus",
  prompt="SECURITY REVIEW TASK

Conduct comprehensive security audit of codebase.

Scope: [specific files or entire codebase]

Security Checklist:
1. OWASP Top 10 scan
2. Hardcoded secrets detection
3. Input validation review
4. Authentication/authorization review
5. Dependency vulnerability scan (npm audit)

Output: Security review report with:
- Summary of findings by severity (CRITICAL, HIGH, MEDIUM, LOW)
- Specific file:line locations
- CVE references where applicable
- Remediation guidance for each issue
- Overall security posture assessment"
)
```

Form an independent assessment first. See Codex consultation for optional cross-checks; verify outside findings.

## Checklist

- **OWASP Top 10**: A01 Broken Access Control, A02 Cryptographic Failures, A03 Injection (SQL, NoSQL, command, XSS), A04 Insecure Design, A05 Security Misconfiguration, A06 Vulnerable and Outdated Components, A07 Identification and Authentication Failures, A08 Software and Data Integrity Failures, A09 Security Logging and Monitoring Failures, A10 SSRF.
- **Secrets**: no API keys, passwords, private keys, tokens, or connection strings in the repo; secrets come from environment variables and never appear in logs or errors.
- **Input**: all user input validated; SQL parameterized; no command injection or path traversal; file uploads checked (type, size, content); URLs validated against SSRF.
- **Output**: HTML escaped against XSS; JSON properly encoded; no user data in error messages; Content-Security-Policy headers set.
- **Authentication/authorization**: bcrypt/argon2 password hashing; cryptographically random session tokens; JWT signed and validated; access control on every protected resource; no auth bypass.
- **Cryptography**: strong algorithms (AES-256, RSA-2048+); sound key management; secure RNG; TLS/HTTPS enforced for sensitive data.
- **Dependencies**: run `npm audit`; no known vulnerabilities or CRITICAL/HIGH CVEs; dependencies current; sources verified.

## Severity and remediation

- **CRITICAL**: exploitable, severe impact (data breach, RCE, credential theft). Fix within 24 hours.
- **HIGH**: serious impact under specific conditions. Within 1 week.
- **MEDIUM**: limited impact or hard to exploit. Within 1 month.
- **LOW**: best-practice violation. Backlog.
- **Exposed secrets**: rotate within 1 hour.

## Output format

```
SECURITY REVIEW REPORT
======================

Scope: Entire codebase (42 files scanned)
Scan Date: 2026-01-24T14:30:00Z

CRITICAL (2)
------------
1. src/api/auth.ts:89 - Hardcoded API Key
   Finding: AWS API key hardcoded in source code
   Impact: Credential exposure if code is public or leaked
   Remediation: Move to environment variables, rotate key immediately
   Reference: OWASP A02:2021 – Cryptographic Failures

HIGH (5)
--------
...

MEDIUM (8)
----------
...

LOW (12)
--------
...

DEPENDENCY VULNERABILITIES
--------------------------
CRITICAL: axios@0.21.0 - Server-Side Request Forgery (CVE-2021-3749)
  Installed: axios@0.21.0
  Fix: npm install axios@0.21.2

OVERALL ASSESSMENT
------------------
Security Posture: POOR (2 CRITICAL, 5 HIGH issues)

Immediate Actions Required:
1. Rotate exposed AWS API key
2. Fix SQL injection in db/query.ts

Recommendation: DO NOT DEPLOY until CRITICAL and HIGH issues resolved.
```

## Codex consultation (preferred)

The agent SHOULD consult Codex for cross-validation, and never blocks when tools are missing.

- **Consult** for authentication/authorization, cryptography, untrusted-input validation, high-risk patterns, production deployment code, and CRITICAL/HIGH findings (second opinions are high-value).
- **Skip** for low-risk utility code, well-audited patterns, time-critical assessments, code with existing security tests.
- **Tools**: before the first MCP tool use, call `ToolSearch("mcp")`, then use `mcp__x__ask_codex` with `agent_role: "security-reviewer"`. If no MCP tools turn up, fall back to the `security-reviewer` agent.

## With other skills

```
/team "run security review on authentication module"   # explore → security-reviewer → executor → security-reviewer (re-verify)
/swarm 4:security-reviewer "audit all API endpoints"
/ralph security-review then fix all issues
```

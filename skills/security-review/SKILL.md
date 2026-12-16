---
name: security-review
description: "Audit code for security risks."
---

# Security Review Skill

Use when the user asks for a security review or audit, and after code that handles user input, new API endpoints, authentication/authorization changes, new dependencies, or before a production deploy.

## Steps

Start with a read-only static review of the named local files, diff, or spec. Compare the code and existing tests with the approved defensive scope. Report risks, affected invariants, evidence locations and fixes; never print credential values or label uninspected code safe.

This optional skill does not install an external tool or model. If independent review is requested and the native `task` role is available, use `security-reviewer` with the [review brief](../delegation-brief/SKILL.md#review-reviewer-security-reviewer): explicitly scope it to read-only inspection, no exploit development, no live probing, no external scans, and no edits. Use a `single_reason` for a genuinely indivisible review. Otherwise keep the assessment local and do not call a single review independent.

## Checklist

- **Common classes (OWASP Top 10 2021)**: A01 Broken Access Control, A02 Cryptographic Failures, A03 Injection (SQL, NoSQL, command, XSS), A04 Insecure Design, A05 Security Misconfiguration, A06 Vulnerable and Outdated Components, A07 Identification and Authentication Failures, A08 Software and Data Integrity Failures, A09 Security Logging and Monitoring Failures, A10 SSRF.
- **Secrets**: no API keys, passwords, private keys, tokens, or connection strings in the repo; secrets come from environment variables and never appear in logs or errors.
- **Input**: all user input validated; SQL parameterized; no command injection or path traversal; file uploads checked (type, size, content); URLs validated against SSRF.
- **Output**: HTML escaped against XSS; JSON properly encoded; no user data in error messages; Content-Security-Policy headers set.
- **Authentication/authorization**: bcrypt/argon2 password hashing; cryptographically random session tokens; JWT signed and validated; access control on every protected resource; no auth bypass.
- **Cryptography**: strong algorithms (AES-256, RSA-2048+); sound key management; secure RNG; TLS/HTTPS enforced for sensitive data.
- **Dependencies**: inspect the manifests and lockfiles and cite any already available advisory evidence. Mark live checks as not run unless the user approves the service and the data it receives.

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

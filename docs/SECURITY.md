# Security Policy

Scire processes confidential legal discovery material. We take
security and data handling seriously and appreciate responsible
disclosure.

## Reporting a vulnerability

Please **do not open a public issue** for security
vulnerabilities. Instead, report privately via GitHub's
[security advisory](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
feature ("Report a vulnerability" under the repository's Security
tab).

Include:

- A description of the issue and its impact.
- Steps to reproduce, or a proof of concept.
- Any suggested remediation.

We aim to acknowledge reports within a few business days and to
keep you updated as we investigate and fix.

## Scope

In scope:

- Authentication/authorization bypass (basic auth, MCP API key
  auth).
- Exposure of document content, page images, or case data
  through unauthenticated channels.
- Injection, SSRF, or path-traversal in the API or queue
  pipeline.
- Secret leakage in logs, error messages, or responses.

## Handling confidential data

This software is designed to process sensitive material:

- Source documents are read from Google Drive and never
  committed to the repository.
- All routes are gated behind basic auth; in production the app
  refuses to start unless `BASIC_AUTH_USER` and `BASIC_AUTH_PASS`
  are set.
- MCP access requires a hashed, revocable API key.
- Do not place real case data, names, or credentials in issues,
  pull requests, tests, or fixtures. Use synthetic data.

## Deploying securely

- Set strong, unique `BASIC_AUTH_*` credentials in production.
- Rotate API keys (OpenAI, Anthropic, Google OAuth) if they may
  have been exposed.
- Keep dependencies current.

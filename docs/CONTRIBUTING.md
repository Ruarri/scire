# Contributing to Scire

Thanks for your interest in improving Scire. This guide covers
local setup, the branch/PR workflow, and the bar for changes.

## Local setup

Prerequisites: **Node.js 22+**, **Postgres 14+**, and **qpdf** on
your `PATH` (`brew install qpdf` on macOS).

```bash
npm install
cp .env.example .env        # fill in OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.
npm run db:setup            # createdb scire && apply schema.pg.sql
npm run dev                 # boots the server + UI on PORT (default 3000)
```

`npm run db:reset` drops and recreates the database from
`schema.pg.sql` if you need a clean slate.

## Tests

```bash
npm test         # vitest run — must pass before opening a PR
npm run typecheck   # tsc --noEmit — must be clean
```

Add or update tests for any behaviour change. The Bates parsing,
validation, and dedup logic are all covered by fast unit tests in
`tests/` — keep that coverage green.

## Branch & PR workflow

- `main` is the integration branch. Open PRs against `main`.
- The hosted deployment auto-deploys from `production`; `main`
  serves as staging. (See `render.yaml`.)
- Keep PRs focused and reasonably small. Include the test
  commands you ran in the PR description.
- Self-review your diff before requesting review.

## Code style

- 2-space indentation; keep lines readable (~80 cols where
  practical).
- TypeScript: no `eslint-disable` to bypass type errors — fix the
  types. No unchecked `any`.
- Match the conventions of the surrounding code.

## Scope & secrets

- Never commit secrets. `.env` is git-ignored; use it for keys.
- This tool processes confidential legal discovery. Treat any
  real case data as out of scope for the repo — tests and
  examples use synthetic data only.

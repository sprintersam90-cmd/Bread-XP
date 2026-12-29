# Bread XP — Deployment Readiness

## Current release

**V1.0.1 — functional local prototype.** The application is designed for local demonstration and workflow testing. It is not yet approved for public student registration or live financial operations.

## Included now

- Public Welcome Arena and player registration/login.
- Player dashboard, missions, leaderboard, rewards vault, achievements and profile.
- Distributor referral submission.
- Verification and Founder dispute resolution.
- Lifetime and seasonal XP progression.
- Commission ledger and approval-based payment batch workflow.
- Prize reserve, contribution and championship calculations.
- Player management, suspension, appeals, season management, audit log and Founder controls.
- PostgreSQL reference schema.
- Automated local integration tests.

## Before public launch

1. Replace the JSON file store with a hosted PostgreSQL connection and transactional data-access layer. The included SQL file is a reference schema; it is not currently connected to the running prototype.
2. Add real phone OTP and account recovery using a selected provider.
3. Add CSRF protection, rate limiting, stricter input validation, security headers, HTTPS-only secure cookies, session persistence and expiry/revocation controls.
4. Add database-backed idempotency and concurrency-safe transactions for referral approval, commission awards, season close and payment batches.
5. Connect customer/purchase evidence to Breadwinner Empire's source records so “genuinely new customer” can be verified.
6. Connect WhatsApp and email services with opt-in and delivery tracking.
7. Connect approved Mobile Money/bank providers. Add signed callbacks, reconciliation, refunds/reversals and failure handling. The current app never transfers money.
8. Add scheduled Friday payment preparation and weekly reports, with Founder approval retained.
9. Configure backups, restore drills, monitoring, alerting, secret storage and operational access controls.
10. Complete privacy notice, consent, retention and Ghana data-protection review before collecting real student/customer data.
11. Conduct mobile-browser, accessibility, load, penetration and end-to-end user acceptance testing.

## Hosting note

A Render Blueprint or service cannot be deployed from this local ZIP alone. Render's Git-backed deployment needs the project pushed to a GitHub, GitLab or Bitbucket repository. No repository URL has been supplied yet. Do not deploy the current JSON-file prototype as a multi-user production service: local filesystem storage is not a safe shared production database and may be ephemeral.

## Demo data and credentials

The included demonstration accounts and sample records are synthetic. Change all demo passwords and remove demo records before any shared environment. Never use real customer or player data in this local prototype.

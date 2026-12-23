# Bread XP — Deployment Readiness

## Current release

**Development migration — NOT production-ready.** The live application routes still use JSON storage and in-memory sessions. PostgreSQL repositories exist for accounts, referrals and sessions, but they are not wired into `server.js`. Do not deploy for public student registration or live financial operations.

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

1. Complete the PostgreSQL migration for every API route. Current `server.js` still uses JSON as its operational store; only selected repositories have been implemented and tested. The production startup guard intentionally blocks all production startup.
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

The repository is connected to GitHub and a Render service exists, but production is intentionally not enabled for this migration branch. Do not bypass the production startup guard. A separate protected staging deployment, with isolated development credentials and no real customer data, is required after all routes are database-backed and end-to-end tests pass.

## Demo data and credentials

The included demonstration accounts and sample records are synthetic. Change all demo passwords and remove demo records before any shared environment. Never use real customer or player data in this local prototype.

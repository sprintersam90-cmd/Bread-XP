# Bread XP — Deployment Readiness & Render Runbook

## Current release

**V1.1.0 — PostgreSQL-backed, hardened backend with Phase-2 integration boundaries.**

- Persistent PostgreSQL storage (`db.js` + `schema.sql`) with automatic JSON fallback (`BREAD_XP_DATA_DIR`) when `DATABASE_URL` is unset.
- Staging database safety guard (`DEPLOY_ENV=staging` blocks any `DATABASE_URL` whose hostname or database name contains `prod` or `staging-live`).
- Persistent PostgreSQL `sessions` table and `idempotency_keys` table.
- Atomic transactions (`runTransaction`) and idempotent XP/commission/dispute/finance/season operations.
- HTTPS `Secure` cookies (`NODE_ENV=production` or `x-forwarded-proto: https`), security headers, CSRF origin/token checks, sliding-window auth rate limiting, and environment-driven seed passwords.
- Clean stubbed boundaries in `integrations.js` for SMS/OTP, WhatsApp/email, and Ghana Mobile Money payouts/callbacks.

## Staging Deployment Checklist (`bread-xp-staging` ONLY)

> **Scope note:** `bread-xp-staging-live` and production remain untouched until explicitly approved.

1. **Branch & Service**: Deploy `bread-xp-staging` from branch `backend-postgres-upgrade` (do NOT push to `main` or modify `bread-xp-staging-live`).
2. **Build & Start commands**:
   - Build Command: `npm ci`
   - Start Command: `npm start`
   - Health Check Path: `/api/health`
3. **Required Environment Variables** on `bread-xp-staging` (see `.env.example`; never commit `.env`):
   - `DEPLOY_ENV=staging`
   - `NODE_ENV=production`
   - `PGSSLMODE=require`
   - `DATABASE_URL` (pointing to the `bread-xp-staging` Postgres database; guarded against `prod` and `staging-live`)
   - `ALLOWED_ORIGINS` (e.g. `https://bread-xp-staging.onrender.com`)
   - `SEED_FOUNDER_PASSWORD`
   - `SEED_VERIFY_PASSWORD`
   - `SEED_SUPPORT_PASSWORD`
   - `SEED_FINANCE_PASSWORD`
   - `SEED_DISTRIBUTOR_PASSWORD`
   - `SEED_PLAYER_PASSWORD`
4. **PostgreSQL End-to-End Verification**:
   - Run `node scripts/verify-postgres.js` with `DEPLOY_ENV=staging` and `DATABASE_URL` pointing to `bread-xp-staging`.
   - Confirm all 5 checks (`a_player_registration_codes`, `b_postgres_session_persistence`, `c_referral_role_check_and_award`, `d_idempotency_replay`, `e_transaction_rollback`) report `PASS` and synthetic test records are cleaned up.
5. **Post-deploy verification**:
   - Confirm `GET /api/health` returns `200` with `"storageMode": "postgres"` and `"integrations": { "otp": false, "messaging": false, "mobileMoney": false }`.
   - Sign in as `founder` using `SEED_FOUNDER_PASSWORD`, verify `bread_sid` and `bread_csrf` cookies carry `Secure` and `SameSite=Lax`.
   - Verify unauthenticated `GET /api/state` returns `401` cleanly.

## Phase-2 External Integrations (Stubbed in `integrations.js`)

The following capabilities remain intentionally stubbed (`{ configured: false, mode: 'stub' }`) until provider credentials and compliance reviews are completed:
- `sendPhoneOtp` — SMS/OTP phone verification and account recovery.
- `sendNotificationMessage` — WhatsApp Business API and email delivery.
- `initiateMobileMoneyPayout` / `verifyMobileMoneyCallback` — Ghana Mobile Money/bank disbursements and signed webhook verification.

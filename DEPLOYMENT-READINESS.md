# Bread XP — Deployment Readiness & Render Runbook

## Current release

**V1.1.0 — PostgreSQL-backed, hardened backend with Phase-2 integration boundaries.**

- Persistent PostgreSQL storage (`db.js` + `schema.sql`) with automatic JSON fallback (`BREAD_XP_DATA_DIR`) when `DATABASE_URL` is unset.
- Persistent PostgreSQL `sessions` table and `idempotency_keys` table.
- Atomic transactions (`runTransaction`) and idempotent XP/commission/dispute/finance/season operations.
- HTTPS `Secure` cookies (`NODE_ENV=production` or `x-forwarded-proto: https`), security headers, CSRF origin/token checks, sliding-window auth rate limiting, and environment-driven seed passwords.
- Clean stubbed boundaries in `integrations.js` for SMS/OTP, WhatsApp/email, and Ghana Mobile Money payouts/callbacks.

## Render Deployment Checklist

1. **Push repository** to GitHub/GitLab/Bitbucket on branch `backend-postgres-upgrade` (or merge to `main`).
2. **Create Blueprint** on Render using `render.yaml` (provisions web service `bread-xp` and PostgreSQL `bread-xp-db`).
3. **Set required secrets** in Render Environment (`sync: false` variables):
   - `ALLOWED_ORIGINS` (e.g. `https://bread-xp.onrender.com`)
   - `SEED_FOUNDER_PASSWORD`
   - `SEED_VERIFY_PASSWORD`
   - `SEED_SUPPORT_PASSWORD`
   - `SEED_FINANCE_PASSWORD`
   - `SEED_DISTRIBUTOR_PASSWORD`
   - `SEED_PLAYER_PASSWORD`
   - Reference template: `.env.example` (never commit `.env`).
4. **Build & Start commands** (configured in `render.yaml`):
   - Build: `npm ci`
   - Start: `npm start`
   - Health check path: `/api/health`
5. **Post-deploy verification**:
   - Confirm `GET /api/health` returns `200` with `"storageMode": "postgres"` and `"integrations": { "otp": false, "messaging": false, "mobileMoney": false }`.
   - Sign in as `founder` using `SEED_FOUNDER_PASSWORD`, verify `bread_sid` and `bread_csrf` cookies carry `Secure` and `SameSite=Lax`.
   - Verify unauthenticated `GET /api/state` returns `401` cleanly.

## Phase-2 External Integrations (Stubbed in `integrations.js`)

The following capabilities remain intentionally stubbed (`{ configured: false, mode: 'stub' }`) until provider credentials and compliance reviews are completed:
- `sendPhoneOtp` — SMS/OTP phone verification and account recovery.
- `sendNotificationMessage` — WhatsApp Business API and email delivery.
- `initiateMobileMoneyPayout` / `verifyMobileMoneyCallback` — Ghana Mobile Money/bank disbursements and signed webhook verification.

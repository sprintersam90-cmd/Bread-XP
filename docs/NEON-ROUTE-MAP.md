# Bread XP Neon Migration — API Route and Storage Map

Target branch: `neon-migration-work`
Scope: planning and implementation reference only. The live `main` branch and production Neon branch are not changed.

## Current storage architecture

The current `server.js` loads `data/bread-xp.json` into one in-memory object at startup. API handlers read and mutate that object, then call `save()` to rewrite the whole JSON file. Neon is currently used only by the database health-check endpoint. Therefore, the application is not yet using Neon as its operational database.

Other current runtime state:
- Sessions are held in an in-memory `Map`; they disappear on restart.
- A missing JSON file causes demo data and demo accounts to be seeded.
- The current health endpoint explicitly reports local JSON storage.
- Most business mutations update multiple related arrays/objects. These must become PostgreSQL transactions, not separate uncoordinated writes.

## API route inventory and target persistence

| API route | Current operation | Target database tables | Important integrity requirements |
|---|---|---|---|
| GET /api/public | Public season, player count, verified referrals, leaderboard | seasons, players, player_season_stats, referral_submissions | Public fields only; calculate leaderboard from approved/current records |
| POST /api/login | Verify password and create session | accounts, players; later persistent sessions if adopted | Password verification; active account/player checks; secure session handling |
| POST /api/logout | Delete in-memory session | persistent sessions if adopted | Revoke session |
| POST /api/register | Create player and account; optional invitation attribution | accounts, players, audit_logs | One transaction; unique username/phone; encrypted phone/payment details; invitation validation |
| GET /api/state | Assemble role-filtered application state | all relevant domain tables | Enforce role-based visibility and privacy in queries/service layer |
| POST /api/referrals | Submit customer purchase referral; detect duplicate/dispute | referral_submissions, audit_logs | Idempotency; customer uniqueness; first valid claim and dispute rules |
| POST /api/referrals/:id/decision | Approve/reject; issue XP, commission, achievements, notification | referral_submissions, players, player_season_stats, xp_transactions, commission_transactions, achievements, notifications, audit_logs | One transaction; only approved valid referral earns rewards; duplicate customer protection |
| POST /api/referrals/:id/resolve-dispute | Founder resolves competing claims and reverses/awards rewards | referral_submissions, players, player_season_stats, xp_transactions, commission_transactions, notifications, audit_logs | One transaction; preserve append-only reversal history; Founder-only |
| POST /api/founder/pause | Change global pause setting | system_settings, audit_logs | Founder-only; atomic setting + audit |
| POST /api/founder/season | Create season and reset seasonal stats | seasons, player_season_stats, audit_logs | Transaction; prevent overlapping active seasons |
| POST /api/founder/close-season | Close active season and record pending reviews | seasons, referral_submissions, audit_logs | Transaction; preserve pending referral review |
| POST /api/founder/approve-champions | Calculate and record awards and notifications | seasons, prize_contributions, championship_awards, achievements, notifications, audit_logs | Transaction; reserve accounting and award idempotency |
| POST /api/finance/contribution | Record margin/cost contribution and reserve allocation | prize_contributions, audit_logs | Transaction; validate non-negative amounts; append-only financial history |
| POST /api/finance/batch | Prepare commission payout batch and items | payment_batches, payment_batch_items, commission_transactions, referral_submissions | Transaction; exclude disputed/suspended players; prevent duplicate active batches |
| POST /api/finance/batch/:id/approve | Founder approves batch | payment_batches, audit_logs | Founder-only; valid state transition |
| POST /api/finance/batch/:id/mark-processed | Record evidence and mark eligible items processed | payment_batches, payment_batch_items, commission_transactions, notifications, audit_logs | Transaction; no claim of actual money transfer; hold disputed/suspended items |
| POST /api/player/:id/status | Suspend/reinstate player; create suspension record | players, suspensions, notifications, audit_logs | Preserve earned XP/commission; permanent ban Founder-only; 7-day appeal window |
| POST /api/appeals/:id/decision | Decide suspension appeal | suspension_appeals, suspensions, players, notifications, audit_logs | Authorized decision; preserve decision history |
| POST /api/appeals | Submit player suspension appeal | suspension_appeals, suspensions, audit_logs | Player-only; enforce 7-day deadline |
| POST /api/profile | Update payment and notification preferences | players, audit_logs | Encrypt payment number; validate allowed payment channels |
| POST /api/founder/add-admin | Create administrative account | accounts, audit_logs | Founder-only; unique username; secure password hash; role allowlist |
| GET /api/health/db | Check Neon connectivity | none | Report connectivity only; not proof that business data uses Neon |
| GET /api/health | Current service health | none | Update description after JSON cutover |

## Target conversion order

1. Finalize table-to-domain mapping and schema compatibility.
2. Implement repository functions for all domain entities with parameterized SQL.
3. Introduce a storage/service layer and convert authentication and registration.
4. Convert referral submission, decision and dispute resolution as one coherent transactional workflow.
5. Convert season, XP, achievements and notifications.
6. Convert finance, commission, reserve, payout batches and awards.
7. Convert player support, suspensions, appeals, profiles, settings and audit.
8. Convert public/state reads and leaderboard queries.
9. Remove JSON as an operational dependency only after all routes are converted and tests pass.
10. Test with a separate protected deployment and development database; verify restart persistence before any production cutover.

## Important safeguards

- Do not deploy this branch to the live Render service or connect it to the production Neon branch during migration work.
- Do not expose a public test service until demo credentials are removed or safely gated and access is protected.
- Do not mix JSON writes and Neon writes as a long-term hybrid design.
- Use database transactions for multi-table operations, parameterized SQL, unique constraints, and idempotency protections.
- Preserve audit and financial ledgers as append-only records; use reversal entries rather than deleting history.
- The current README demo credentials and automatic demo seeding must be addressed before any public test deployment.
- A successful database health check alone does not mean migration is complete.

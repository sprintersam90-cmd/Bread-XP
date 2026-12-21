# Bread XP — Neon Migration Work Plan

## Safety boundary

- All schema work so far is on Neon branch `bread-xp-development`.
- Neon `production` has not been changed.
- This work is isolated on Git branch `neon-migration-work`; `main` is unchanged.
- The repository does not contain `data/bread-xp.json`. The running app creates this file at runtime. Therefore the real runtime JSON state has not yet been exported or migrated.
- Do not switch the live service to PostgreSQL until a verified export and row-count/reconciliation report exist.

## Current application storage

`server.js` loads `data/bread-xp.json` into one in-memory object and writes the entire object synchronously after mutations. On first start, it creates synthetic demo data via `seed()`. The app state currently contains:

- `meta`
- `users`, `players`, `seasons`, `referrals`
- `xpLedger`, `commissionLedger`, `paymentBatches`, `prizeLedger`, `contributions`
- `achievements`, `notifications`, `suspensions`, `appeals`, `audit`, `settings`

The current README explicitly describes the JSON file as the local prototype's data store. No `data/` directory or JSON export is committed in the repository.

## Existing Neon development schema

The 17 tables from `schema.sql` have been applied successfully to `bread-xp-development` and verified:

`accounts`, `players`, `seasons`, `player_season_stats`, `referral_submissions`, `xp_transactions`, `commission_transactions`, `payment_batches`, `payment_batch_items`, `prize_contributions`, `championship_awards`, `achievements`, `notifications`, `suspensions`, `suspension_appeals`, `system_settings`, `audit_logs`.

All application tables are currently empty.

## Mapping and transformation rules to implement

| JSON collection | PostgreSQL destination |
|---|---|
| users | accounts |
| players | players + player_season_stats |
| seasons | seasons |
| referrals | referral_submissions |
| xpLedger | xp_transactions |
| commissionLedger | commission_transactions |
| paymentBatches | payment_batches + payment_batch_items |
| contributions | prize_contributions |
| prizeLedger | championship_awards only where it represents an award; reserve contributions must reconcile to prize_contributions |
| achievements | achievements |
| notifications | notifications |
| suspensions | suspensions |
| appeals | suspension_appeals |
| audit | audit_logs |
| settings | system_settings |

## Important compatibility and security gaps to resolve before writing the adapter

1. The current `players` object stores phone numbers and payment numbers as plaintext. The schema requires encrypted values plus lookup hashes. A server-side encryption key and a stable keyed lookup-hash secret must be configured as Render secrets; neither belongs in Git.
2. The current `players` object carries lifetime/season XP and commission totals as denormalized counters. The schema stores XP and commission in ledgers and seasonal stats. Migration must reconcile counters against ledgers and report any differences; it must not silently invent missing ledger entries.
3. Some demo players have aggregate XP/commission values that do not reconcile with the empty demo ledgers. These are synthetic demo fixtures, not valid production history.
4. `seasons.created_by` and multiple ledger actor columns require valid account foreign keys. Legacy system/demo actor identifiers may need an explicit, auditable migration mapping.
5. The current referral records do not all carry the fields required by the normalized schema (for example purchase timestamp, submitter account, evidence type/reference). Any legacy values must be explicitly mapped or flagged for review, not guessed.
6. The current synchronous whole-object save model must be replaced with awaited PostgreSQL transactions. A blind whole-state JSONB snapshot is not the final normalized design and would not provide concurrency-safe ledger/idempotency guarantees.
7. Session records currently live only in an in-memory Map. Database persistence for business data does not by itself make login sessions survive restart; session persistence is a separate follow-up requirement.

## Migration sequence

The owner confirmed that the existing live JSON records are disposable test data and are not authoritative business records. Therefore, do not export or import those records as genuine history. Keep the existing JSON implementation available only as a temporary rollback reference while the new database-backed version is developed. Use a clearly labelled clean development seed on `bread-xp-development`; do not carry forward fabricated XP, commission, or referral history as if it were real.

1. Complete a schema-to-application compatibility review. Resolve mismatches before writing data-access code, including the required `created_by` season actor, referral submitter/evidence fields, suspension-to-appeal relationship, notification channel mapping, payment-batch states, and achievement codes.
2. Implement a PostgreSQL repository layer with parameterized queries and explicit transaction helpers. Do not use a whole-state JSON/JSONB snapshot as the permanent store.
3. Convert authentication and player registration/profile reads and writes to PostgreSQL, including encrypted phone/payment details and keyed lookup hashes. Keep secrets out of source control.
4. Convert public state and dashboard reads, seasons, referrals, XP, commission, prize contributions/awards, payments, notifications, suspensions/appeals, settings, and audit writes. Related business changes must be atomic transactions with idempotency protection.
5. Add automated database integration tests against the Neon development branch for every converted workflow and for restart persistence. Retain the existing JSON-based tests until equivalent database tests pass; do not claim parity before then.
6. Create a separate, protected test deployment using only the development branch and non-production credentials. Remove or disable hardcoded demo credentials before exposing any test deployment publicly.
7. Verify all app routes read/write Neon, confirm data survives process restart/redeploy, and review security and operational safeguards. Only then prepare a separate production cutover plan for explicit owner approval.

## Current status

Schema is installed on the Neon development branch and the connection helper exists, but the application still uses JSON for all business operations. No business records have been migrated or seeded in Neon. No Render environment variables, deployment settings, live service, or Neon production branch have been changed. The next implementation milestone is schema compatibility plus the PostgreSQL repository and account/player workflows.

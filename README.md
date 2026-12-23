# Bread XP — Integrated Local Prototype

**Breadwinner Empire · Everyone Must Rise.**  
Version: 1.0.0 · Primary market: Ghanaian university and tertiary students

Bread XP is a mobile-first, full-stack local prototype for the campus referral, XP progression, leaderboard, commissions, seasons, championships and administration workflows described in the Master Project Handover V1.0.

## 1. Run the application

Requirements: Node.js 20 or newer. No npm packages are required.

```bash
cd bread-xp
npm start
```

Then open **http://localhost:3000** in a browser. The server creates `data/bread-xp.json` on first run and saves changes there. Run `npm test` to execute the automated integration checks. Keep this file safe: it contains the local prototype's player and financial records.

To reset to the original demonstration data, stop the server and delete `data/bread-xp.json`. Restart the application to seed a fresh demonstration database.

## 2. Demo accounts

All passwords below are for local demonstration only. Change or replace them before any shared test environment.

| Role | Username | Password |
|---|---|---|
| Founder / Super Admin | `founder` | `Rise2027!` |
| Verification Admin | `verify` | `Verify2027!` |
| Player Support Admin | `support` | `Support2027!` |
| Finance Admin | `finance` | `Finance2027!` |
| Distributor | `distributor` | `Bread2027!` |
| Player | `shadowx` | `Player2027!` |
| Player | `novaqueen` | `Player2027!` |
| Player | `kjstorm` | `Player2027!` |
| Player | `pixelace` | `Player2027!` |

Seeded invitation codes: `INV-SHADOW`, `INV-NOVA`, `INV-KJ`, `INV-PIXEL`.

## 3. Implemented workflows

### Player
- Public welcome page, player registration and login.
- Permanent Player ID, unique username, referral code and separate invitation code.
- Player dashboard with seasonal/lifetime XP, rank, next-rank progress, commission balance and leaderboard position.
- Missions, leaderboard, Rewards Vault, achievements and profile preferences.
- In-dashboard notifications and suspension appeal submission.

### Referral operations
- Distributor referral submission with customer, ambassador and purchase details.
- 24-hour submission window; late submissions require a supported independent evidence type and evidence reference.
- Duplicate customer claims are placed into a dispute state and held for Founder resolution.
- Verification approval awards exactly 100 XP and GH₵1 once per genuinely new customer, regardless of loaf quantity.
- Rejected claims do not award XP or commission.
- Referral approval is role-protected and audited.

### Progression and seasons
- Five lifetime ranks and separate seasonal XP.
- Leaderboard ordering by seasonal XP, then earliest recorded timestamp of reaching the final XP total, then verified referral count.
- Season close preserves pending claims submitted within the season; timely claims can be verified after closure.
- Founder can certify champions and start a new season after certification.
- Achievement badges are recognition-only and award no bonus XP.

### Finance and championships
- Commission ledger and weekly payment batch preparation.
- Finance Admin prepares a batch; Founder approves; Finance Admin records external payment evidence.
- No minimum commission payout; outstanding amounts carry forward.
- Contribution calculation: gross profit − referral commissions − operating costs.
- 15% of positive contribution enters the prize reserve.
- Championship allocations: Veteran 10%, Master 15%, Grandmaster 20%, Mythic 25%, Overall 30%.
- Tier performance bands use the highest reached threshold: 50%, 75% or 100% of that tier's allocation. Mythic uses 3,000 / 4,000 / 5,000 XP thresholds.
- Award records store the target 50% cash / 35% products / 15% recognition composition.
- Unallocated and unused reserve remains carried forward.

### Administration and controls
- Founder, Verification, Support, Finance and Distributor roles.
- Backend permission checks for sensitive operations.
- Temporary suspension, seven-day suspension appeal window and Founder-only permanent-ban authority.
- Global Pause blocks new registrations, referral submissions, XP awards and payment batch processing.
- Audit log for important actions.

## 4. Important business-rule defaults and interpretation

1. XP band boundaries are inclusive at the published threshold. For example, Veteran 500–699 XP = 50%, 700–899 = 75%, and 900+ within Veteran = 100%. The same pattern is applied to the other tiers. Mythic: 3,000–3,999 = 50%; 4,000–4,999 = 75%; 5,000+ = 100%.
2. A seasonal XP award is attributed to the season in which the customer's purchase occurred (`purchaseAt`), provided the purchase occurred between the season start and end. The leaderboard tie-break timestamp is when the XP is actually awarded after verification. A referral submitted later may therefore earn lifetime XP and commission without adding seasonal XP if its purchase falls outside every eligible season.
3. Duplicate claims submitted before verification are held as a dispute. Founder selects the winning claim after reviewing evidence. If a previously verified claim is later disputed and loses, its XP and commission earned are reversed in the ledger. If the commission was already paid, a reconciliation debt is recorded; the prototype does not attempt to recover money automatically.
4. A new season cannot be started until the previous season is certified. Creating a new season resets seasonal XP but preserves lifetime XP and historical season records.
5. The prototype records a contribution only when an authorised Finance Admin or Founder enters the actual accounting figures. It does not yet import Breadwinner Empire sales, bakery cost or operating-expense records.

## 5. What is simulated or not yet connected

This is a **functional local prototype**, not a production deployment. These capabilities need external services and security work:

- Phone OTP / SMS delivery and verified-phone activation.
- WhatsApp Business API and email delivery.
- Mobile Money and bank transfer initiation, provider callbacks and reconciliation.
- Hosted PostgreSQL, automated backups, disaster recovery and database migrations.
- Production identity provider, password reset and account recovery.
- Real-time push/WebSocket updates across devices. The current interface refreshes after actions and when the user refreshes/navigates.
- Integration with Breadwinner Empire's actual customer and purchase records to prove that a customer is genuinely new.
- Scheduled Friday payment runs and automatic weekly financial reports.
- Legal review of privacy notice, consent, data retention and Ghana data-protection obligations.

The local payment workflow only records an administrator's statement that an external payment was processed. It does **not** send money. Registration does not send an OTP; it is explicitly marked as prototype registration in the audit log.

## 6. Data and security notes

- Passwords are stored as salted scrypt hashes using Node's built-in crypto library.
- Session cookies are HttpOnly and SameSite=Lax. Local sessions are held in memory and end when the server restarts.
- The JSON file is convenient for a single-user local demonstration, but it is not a multi-user production database and does not provide robust transaction locking or concurrent-write guarantees.
- Use HTTPS, Secure cookies, CSRF protection, rate limiting, input validation, monitoring, secrets management, database transactions and least-privilege infrastructure before public deployment.
- The demo database includes synthetic names and phone numbers. Do not replace these with real customer data until production privacy and security controls are in place.

## 7. Suggested test sequence

1. Sign in as `player` (`shadowx`) and inspect Dashboard, Missions, Arena, Rewards Vault and Profile.
2. Sign out and sign in as `distributor`.
3. Submit a referral using Player ID `BP-0001`, a new test customer phone number, a purchase date within 24 hours, and purchase details.
4. Sign in as `verify`, open Verification Arena and approve the claim.
5. Sign back in as `shadowx`; confirm +100 XP, +1 verified referral and GH₵1 commission.
6. Submit a second claim with the same customer phone but a different ambassador. Confirm both claims enter dispute status.
7. Sign in as `founder`, resolve the dispute and check the audit log.
8. Sign in as `finance`, record a contribution and prepare a payment batch.
9. Sign in as `founder`, approve the batch. Sign in as `finance` and record a transaction reference to simulate external payment evidence.
10. As Founder, close a season, verify timely pending referrals, certify champions and create the next season.
11. Test Global Pause and role restrictions.

## 8. Automated tests

Run `npm test`. The test suite starts an isolated temporary instance and checks public page delivery, role permissions, referral verification rewards, duplicate-claim dispute resolution and Global Pause. Test data is removed after the run.

## 9. Project structure

```text
bread-xp/
├── server.js              # HTTP server, API, permissions and business rules
├── package.json           # Zero-dependency Node project
├── README.md              # Setup and test guide
├── TEST-REPORT.md         # Local smoke-test results
├── database/
│   └── schema.sql         # Reference production PostgreSQL schema
├── public/
│   ├── index.html         # Application shell
│   ├── styles.css         # Responsive gaming-inspired design
│   └── app.js             # Public, player and admin interfaces
└── data/
    └── bread-xp.json      # Created automatically on first run
```

## 10. Database schema

`database/schema.sql` contains a reference PostgreSQL schema for production migration. It defines accounts and roles, players, seasons and seasonal stats, referral claims and dispute grouping, XP and commission ledgers, payment batches, prize contributions, championship awards, achievements, notifications, suspensions, appeals, settings and audit logs. It is not connected to the local JSON prototype and should be reviewed and migrated transactionally before production use.

## 11. Production architecture recommendation

For the production platform, retain the same module boundaries but replace the local JSON store with PostgreSQL and transactional server-side services. Use a managed authentication/OTP provider, an approved messaging provider, and Mobile Money/payment integrations with signed callbacks. The core referral approval, XP, commission and season-close operations should run in database transactions with idempotency keys and immutable ledger entries.

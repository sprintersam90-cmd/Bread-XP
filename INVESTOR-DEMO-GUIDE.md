# Bread XP — Investor Demonstration Guide

**Breadwinner Empire · Everyone Must Rise.**  
**Purpose:** Demonstrate the working product journey using synthetic demonstration records.

## Important demonstration notice

This is a prototype environment. The seeded players, customer records, referral evidence, commission balances, XP, prize reserve and orders (where shown) are demonstration data. No real customer is being charged and no Mobile Money transfer is initiated. Do not enter real customer personal information or real payment credentials.

The current local prototype persists its operational state in a JSON file. PostgreSQL repositories and integration tests exist in the development branch, but the complete application routes have not yet been migrated to PostgreSQL. Production deployment remains blocked intentionally.

## Start the demonstration

Requirements: Node.js 20 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000.

Run the automated prototype suite:

```bash
npm test
```

Run the PostgreSQL development integration suite only when the dedicated test database environment is configured:

```bash
npm run test:neon
```

## Demonstration accounts

All accounts and passwords below are synthetic demo credentials. Use only in a controlled demonstration environment.

| Role | Username | Password |
|---|---|---|
| Founder | founder | Rise2027! |
| Verification Admin | verify | Verify2027! |
| Player Support | support | Support2027! |
| Finance Admin | finance | Finance2027! |
| Distributor | distributor | Bread2027! |
| Player | shadowx | Player2027! |
| Player | novaqueen | Player2027! |
| Player | kjstorm | Player2027! |
| Player | pixelace | Player2027! |

Seeded invitation codes: `INV-SHADOW`, `INV-NOVA`, `INV-KJ`, `INV-PIXEL`.

## Suggested 12-minute investor walkthrough

### 1. Public arena (1 minute)
Show the public leaderboard, current season and programme identity. Explain that Bread XP turns customer referrals into a measurable campus growth and rewards system.

### 2. Player experience (2 minutes)
Sign in as `shadowx`. Show:
- Seasonal XP and lifetime XP.
- Rank and progression.
- Leaderboard position.
- Referral code and player profile.
- Commission balance, achievements and notifications.

Explain the distinction: invitation codes attribute new player registrations; referral codes attribute customer purchases. Registration alone does not earn referral rewards.

### 3. Distributor journey (2 minutes)
Sign in as `distributor`. Submit a new customer purchase against an active ambassador. Use clearly fictional customer details and a current purchase date. Show the pending referral record.

### 4. Verification and reward (2 minutes)
Sign in as `verify`. Approve the pending referral. Return to the player account and show the reward: 100 XP and GH₵1 commission for one approved, eligible customer referral. Explain that duplicate claims are held for dispute review and cannot simply be rewarded twice.

### 5. Finance workflow (2 minutes)
Sign in as `finance`. Show commission and finance views, payment batch preparation and contribution/reserve records available in the seeded demonstration. Explain that this prototype records simulated financial activity; it does not send actual payments.

### 6. Founder and governance (2 minutes)
Sign in as `founder`. Show role administration, season controls, Global Pause, audit trail and dispute resolution. Explain that Finance, Verification and Support roles have distinct permissions.

### 7. Close (1 minute)
Summarise the value:
- A traceable customer acquisition channel.
- Clear attribution and anti-duplication controls.
- Gamified player motivation through XP, ranks and seasons.
- Commission and finance visibility.
- Central oversight and auditability.

## Business economics to explain

Illustrative loaf economics currently used in Breadwinner Empire planning:
- Purchase cost: GH₵12.
- Selling price: GH₵15.
- Gross margin: GH₵3.
- Referral commission: GH₵1 per approved eligible referral.

The GH₵1 referral reward is one-third of the GH₵3 gross margin before transport, packaging, operating costs, taxes or other overheads. It is therefore important to measure contribution and unit economics during a pilot before scaling.

The reserve policy is 15% of positive contribution after referral commissions and operating costs—not 15% of gross sales.

## Prototype capability boundaries

| Capability | Demonstration status |
|---|---|
| Player registration and login | Functional prototype |
| Player profiles and referral/invitation codes | Functional prototype |
| Referral submission and verification | Functional prototype |
| Duplicate referral dispute and Founder resolution | Functional prototype |
| XP, commissions, ranks and leaderboard | Functional prototype |
| Role-specific dashboards and permissions | Functional prototype; security review still required |
| Seasons, finance, prize reserve and audit workflows | Demonstration workflows; verify each scenario before investor presentation |
| Persistent PostgreSQL application storage | Not yet fully integrated into application routes |
| OTP, live WhatsApp/SMS/email | Not connected |
| Real Mobile Money/payment gateway | Not connected |
| Production security, backups and monitoring | Not certified |
| Live customer ordering and fulfilment | Not yet certified as a complete end-to-end production workflow |

## Investor claims: safe wording

Say: "Bread XP has a working prototype demonstrating player registration, referral attribution, verification, XP and commission rewards, leaderboard progression and administrative oversight."

Do not say: "Bread XP is production-ready", "payments are live", "all records are stored in production PostgreSQL", or "OTP/WhatsApp integrations are active". Those claims are not currently true.

## Resetting the demo data

Stop the server, then remove the local `data/bread-xp.json` file. On restart, the prototype creates fresh synthetic seed records. Do not delete or modify production data for a demonstration reset.

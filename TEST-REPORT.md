# Bread XP Prototype — Automated Test Report

Date: 19 December 2026  
Runtime: Node.js 22  
Test command: `npm test` (`node --test`)

## Automated results

| Test | Result |
|---|---|
| Public application page and public arena endpoint | PASS |
| Player cannot approve referrals | PASS |
| Referral verification awards exactly 100 XP and GH₵1 once | PASS |
| Duplicate customer claims enter dispute state | PASS |
| Founder can resolve a duplicate referral dispute | PASS |
| Global Pause blocks new referral submissions | PASS |
| JavaScript syntax checks (`server.js`, `public/app.js`) | PASS |

**Automated suite: 5 tests passed, 0 failed.**

The tests run against an isolated temporary data directory and delete it after completion. They do not use the persistent demonstration data.

## Manual / production tests still required

These tests do not certify production security, concurrency, OTP delivery, WhatsApp/email delivery, real payment-provider behaviour, hosted PostgreSQL performance, legal compliance or deployment health. Those capabilities are not connected in this local prototype.

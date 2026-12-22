'use strict';

// Opt-in integration tests. They never use DATABASE_URL: a dedicated test URL
// and a second explicit safety switch are required.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const enabled = Boolean(process.env.BREAD_XP_TEST_DATABASE_URL && process.env.BREAD_XP_ALLOW_TEST_DB === '1');

if (enabled) {
  process.env.DATABASE_URL = process.env.BREAD_XP_TEST_DATABASE_URL;
  const key = () => crypto.randomBytes(32).toString('base64');
  process.env.BREAD_XP_ENCRYPTION_KEY ||= key();
  process.env.BREAD_XP_LOOKUP_HMAC_KEY ||= key();
}

const { getPool, closeDatabase } = require('../db');
const { submitReferral, decideReferral, resolveReferralDispute } = require('../repositories/referrals');
const { encryptSensitive, lookupHash } = require('../security');

test('Neon referral workflow preserves rewards, Founder authority and transaction atomicity', {
  skip: !enabled && 'Set BREAD_XP_TEST_DATABASE_URL and BREAD_XP_ALLOW_TEST_DB=1 to run against a dedicated development database.'
}, async t => {
  const pool = getPool();
  const tag = 'NEON_TEST_' + crypto.randomBytes(6).toString('hex');
  const accountIds = [tag + '_founder', tag + '_verifier', tag + '_player_a', tag + '_player_b'];
  const playerIds = [tag + '_amb_a', tag + '_amb_b'];
  const seasonId = tag + '_season';
  const referralIds = [];
  const actorFounder = { id: accountIds[0], role: 'founder' };
  const actorVerifier = { id: accountIds[1], role: 'verification_admin' };
  const now = new Date();
  const phone = suffix => '+23320' + suffix.padStart(7, '0');
  const makeInput = (ambassadorId, customerPhone, customerName, purchaseAt = now) => ({
    customerName, customerPhone, ambassadorId, purchaseLoaves: 2,
    purchaseAmount: 30, purchaseAt: purchaseAt.toISOString(), evidenceType: 'standard_record',
    campus: 'Neon test campus'
  });

  try {
    await pool.query(
      'INSERT INTO accounts (id,username,password_hash,role,display_name) VALUES ($1,$2,$3,$4,$5),($6,$7,$3,$8,$9),($10,$11,$3,$12,$13),($14,$15,$3,$12,$16)',
      [accountIds[0], tag+'_founder', 'test-hash', 'founder', 'Test Founder',
       accountIds[1], tag+'_verifier', 'verification_admin', 'Test Verifier',
       accountIds[2], tag+'_player_a', 'player', 'Test Player A',
       accountIds[3], tag+'_player_b', 'Test Player B']
    );
    for (let i=0;i<2;i++) {
      const p=phone(String(1000000 + Math.floor(Math.random()*8000000)));
      await pool.query(
        'INSERT INTO players (id,account_id,first_name,gaming_username,phone_ciphertext,phone_lookup_hash,campus,referral_code,invitation_code,preferred_payment_method,payment_details_ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [playerIds[i],accountIds[i+2],'Test','test_'+tag+'_'+i,encryptSensitive(p),lookupHash(p),'Neon test campus','RC_'+tag+'_'+i,'INV_'+tag+'_'+i,'MTN MoMo',encryptSensitive(p)]
      );
    }
    await pool.query(
      "INSERT INTO seasons (id,season_number,name,starts_at,ends_at,status,created_by) VALUES ($1,$2,$3,$4,$5,'active',$6)",
      [seasonId, 900000 + Math.floor(Math.random()*90000), 'Neon Integration Test', new Date(now.getTime()-86400000), new Date(now.getTime()+86400000), accountIds[0]]
    );

    await t.test('a second claim for the same customer opens a dispute and holds rewards', async () => {
      const customerPhone=phone('7654321');
      const first=await submitReferral(makeInput(playerIds[0],customerPhone,'Test Customer'),actorVerifier);
      referralIds.push(first.id);
      assert.equal(first.status,'pending');
      const second=await submitReferral(makeInput(playerIds[1],customerPhone,'Test Customer'),actorVerifier);
      referralIds.push(second.id);
      assert.equal(second.status,'disputed');
      const rows=await pool.query('SELECT id,status,rewards_held,dispute_group_id FROM referral_submissions WHERE id = ANY($1::text[])',[referralIds]);
      assert.equal(rows.rowCount,2);
      assert.ok(rows.rows.every(x=>x.status==='disputed' && x.rewards_held && x.dispute_group_id===second.disputeGroupId));
      const unauthorized=await assert.rejects(
        resolveReferralDispute(second.disputeGroupId,second.id,'test',{id:accountIds[1],role:'verification_admin'}),
        e=>e.status===403
      );
      assert.equal(unauthorized,undefined);
      await resolveReferralDispute(second.disputeGroupId,second.id,'Founder integration test decision',actorFounder);
      const awards=await pool.query("SELECT COUNT(*)::int AS n FROM xp_transactions WHERE referral_id = ANY($1::text[]) AND transaction_type='referral_verified'",[referralIds]);
      const commissions=await pool.query("SELECT COUNT(*)::int AS n FROM commission_transactions WHERE referral_id = ANY($1::text[]) AND transaction_type='earned'",[referralIds]);
      assert.equal(awards.rows[0].n,1);
      assert.equal(commissions.rows[0].n,1);
      const resolved=await pool.query('SELECT id,status,rewards_held FROM referral_submissions WHERE id = ANY($1::text[])',[referralIds]);
      assert.equal(resolved.rows.filter(x=>x.status==='verified').length,1);
      assert.equal(resolved.rows.filter(x=>x.status==='rejected').length,1);
      assert.ok(resolved.rows.every(x=>!x.rewards_held));
    });

    await t.test('approval awards exactly 100 XP and GH₵1 once; repeated approval adds nothing', async () => {
      const submitted=await submitReferral(makeInput(playerIds[0],phone('7654322'),'Approval Customer'),actorVerifier);
      referralIds.push(submitted.id);
      const approved=await decideReferral(submitted.id,'approve','Integration test',actorVerifier);
      assert.equal(approved.xpAwarded,100);
      assert.equal(Number(approved.commissionAwarded),1);
      await assert.rejects(decideReferral(submitted.id,'approve','Repeat',actorVerifier),e=>e.status===409);
      const xp=await pool.query("SELECT COALESCE(SUM(amount),0)::int AS total,COUNT(*)::int AS n FROM xp_transactions WHERE referral_id=$1 AND transaction_type='referral_verified'",[submitted.id]);
      const commission=await pool.query("SELECT COALESCE(SUM(amount),0)::numeric AS total,COUNT(*)::int AS n FROM commission_transactions WHERE referral_id=$1 AND transaction_type='earned'",[submitted.id]);
      assert.equal(xp.rows[0].total,100);
      assert.equal(xp.rows[0].n,1);
      assert.equal(Number(commission.rows[0].total),1);
      assert.equal(commission.rows[0].n,1);
    });

    await t.test('seasonal XP follows purchase date across a season boundary', async () => {
      const priorSeasonId = tag + '_prior_season';
      await pool.query(
        "INSERT INTO seasons (id,season_number,name,starts_at,ends_at,status,created_by) VALUES ($1,$2,$3,$4,$5,'closed_pending_approval',$6)",
        [priorSeasonId, 990000 + Math.floor(Math.random()*9000), 'Prior Neon Test Season',
         new Date(now.getTime()-72*3600000), new Date(now.getTime()-48*3600000), accountIds[0]]
      );
      const purchaseAt = new Date(now.getTime() - 60 * 60 * 60 * 1000);
      const lateInput = makeInput(playerIds[0], phone('7654324'), 'Purchase Date Customer', purchaseAt);
      lateInput.evidenceType = 'payment_receipt';
      lateInput.independentEvidence = 'test-receipt-reference';
      const submitted = await submitReferral(lateInput, actorVerifier);
      referralIds.push(submitted.id);
      const approved = await decideReferral(submitted.id, 'approve', 'Purchase-date season test', actorVerifier);
      assert.equal(approved.xpAwarded, 100);
      const award = await pool.query(
        'SELECT season_id FROM xp_transactions WHERE referral_id=$1 AND transaction_type=$2',
        [submitted.id, 'referral_verified']
      );
      assert.equal(award.rows[0].season_id, priorSeasonId);
      const priorStats = await pool.query(
        'SELECT seasonal_xp FROM player_season_stats WHERE season_id=$1 AND player_id=$2',
        [priorSeasonId, playerIds[0]]
      );
      assert.equal(priorStats.rows[0].seasonal_xp, 100);
      const currentStats = await pool.query(
        'SELECT seasonal_xp FROM player_season_stats WHERE season_id=$1 AND player_id=$2',
        [seasonId, playerIds[0]]
      );
      assert.equal(currentStats.rows[0].seasonal_xp, 100);
      await pool.query('DELETE FROM player_season_stats WHERE season_id=$1', [priorSeasonId]);
      await pool.query('DELETE FROM xp_transactions WHERE referral_id=$1', [submitted.id]);
      await pool.query('DELETE FROM seasons WHERE id=$1', [priorSeasonId]);
    });

    await t.test('a failed approval rolls back its status update and leaves no reward rows', async () => {
      const submitted=await submitReferral(makeInput(playerIds[1],phone('7654323'),'Rollback Customer'),actorVerifier);
      referralIds.push(submitted.id);
      await assert.rejects(
        decideReferral(submitted.id,'approve','Force FK failure',{id:tag+'_missing_actor',role:'verification_admin'})
      );
      const row=await pool.query('SELECT status FROM referral_submissions WHERE id=$1',[submitted.id]);
      const xp=await pool.query('SELECT COUNT(*)::int AS n FROM xp_transactions WHERE referral_id=$1',[submitted.id]);
      const commission=await pool.query('SELECT COUNT(*)::int AS n FROM commission_transactions WHERE referral_id=$1',[submitted.id]);
      assert.equal(row.rows[0].status,'pending');
      assert.equal(xp.rows[0].n,0);
      assert.equal(commission.rows[0].n,0);
    });
  } finally {
    // Delete only this run's uniquely tagged fixtures, in FK-safe order.
    await pool.query('DELETE FROM audit_logs WHERE target_id = ANY($1::text[]) OR actor_account_id = ANY($2::text[])',[referralIds.concat([seasonId]),accountIds]);
    await pool.query('DELETE FROM notifications WHERE player_id = ANY($1::text[])',[playerIds]);
    await pool.query('DELETE FROM achievements WHERE player_id = ANY($1::text[])',[playerIds]);
    await pool.query('DELETE FROM commission_transactions WHERE referral_id = ANY($1::text[]) OR player_id = ANY($2::text[])',[referralIds,playerIds]);
    await pool.query('DELETE FROM xp_transactions WHERE referral_id = ANY($1::text[]) OR player_id = ANY($2::text[])',[referralIds,playerIds]);
    await pool.query('DELETE FROM player_season_stats WHERE season_id=$1 OR player_id = ANY($2::text[])',[seasonId,playerIds]);
    await pool.query('DELETE FROM referral_submissions WHERE id = ANY($1::text[]) OR submitted_by = ANY($2::text[])',[referralIds,accountIds]);
    await pool.query('DELETE FROM players WHERE id = ANY($1::text[])',[playerIds]);
    await pool.query('DELETE FROM seasons WHERE id = $1 OR id = $2',[seasonId, tag + '_prior_season']);
    await pool.query('DELETE FROM accounts WHERE id = ANY($1::text[])',[accountIds]);
    await closeDatabase();
  }
});

'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('../db');
const { encryptSensitive, lookupHash, normalizePhone } = require('../security');

const makeId = prefix => prefix + '_' + crypto.randomBytes(8).toString('hex');
const clean = value => String(value ?? '').trim();

async function submitReferral(input, actor) {
  const customerName = clean(input.customerName);
  const customerPhone = normalizePhone(input.customerPhone);
  const loaves = Number(input.purchaseLoaves);
  const purchaseAmount = Number(input.purchaseAmount);
  const purchaseAt = new Date(input.purchaseAt);
  const late = Number.isFinite(purchaseAt.getTime()) && Date.now() - purchaseAt.getTime() > 86400000;
  const evidenceType = clean(input.evidenceType) || 'standard_record';
  const evidenceReference = clean(input.independentEvidence || input.evidence) || null;
  const allowedLateEvidence = ['customer_confirmation', 'payment_receipt', 'delivery_confirmation'];

  if (!customerName || !customerPhone || !clean(input.ambassadorId) ||
      !Number.isInteger(loaves) || loaves < 1 ||
      !Number.isFinite(purchaseAmount) || purchaseAmount <= 0 ||
      !input.purchaseAt || !Number.isFinite(purchaseAt.getTime()) ||
      purchaseAt.getTime() > Date.now() + 300000) {
    throw Object.assign(new Error('Check the customer, ambassador and purchase details.'), { status: 400 });
  }
  if (late && (!clean(input.independentEvidence) || !allowedLateEvidence.includes(evidenceType))) {
    throw Object.assign(new Error('Late submissions require an independent confirmation type and evidence reference.'), { status: 400 });
  }

  const phoneHash = lookupHash(customerPhone);
  return withTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [phoneHash]);

    const playerResult = await client.query(
      'SELECT id, campus, referral_code, status FROM players WHERE id = $1 FOR UPDATE',
      [clean(input.ambassadorId)]
    );
    const player = playerResult.rows[0];
    if (!player || player.status !== 'active') {
      throw Object.assign(new Error('The ambassador was not found or is not active.'), { status: 400 });
    }

    const pause = await client.query("SELECT setting_value FROM system_settings WHERE setting_key = 'globalPause'");
    if (pause.rows[0]?.setting_value === true) {
      throw Object.assign(new Error('Referral submissions are paused.'), { status: 423 });
    }

    const existing = await client.query(
      'SELECT id, dispute_group_id FROM referral_submissions WHERE customer_phone_lookup_hash = $1 AND status <> $2 ORDER BY submitted_at FOR UPDATE',
      [phoneHash, 'rejected']
    );
    const referralId = makeId('REF');
    const disputeGroupId = existing.rowCount ? (existing.rows[0].dispute_group_id || makeId('DIS')) : null;

    if (existing.rowCount) {
      await client.query(
        'UPDATE referral_submissions SET status = $2, dispute_group_id = $3, rewards_held = TRUE WHERE customer_phone_lookup_hash = $1 AND status <> $4',
        [phoneHash, 'disputed', disputeGroupId, 'rejected']
      );
    }

    await client.query(
      'INSERT INTO referral_submissions (id, customer_name, customer_phone_ciphertext, customer_phone_lookup_hash, ambassador_player_id, referral_code, campus, purchase_loaves, purchase_amount, purchase_at, submitted_by, evidence_type, evidence_reference, is_late, status, dispute_group_id, rewards_held) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)',
      [referralId, customerName, encryptSensitive(customerPhone), phoneHash, player.id,
       player.referral_code, clean(input.campus) || player.campus, loaves, purchaseAmount,
       purchaseAt.toISOString(), actor.id, evidenceType, evidenceReference, late,
       existing.rowCount ? 'disputed' : 'pending', disputeGroupId, Boolean(existing.rowCount)]
    );

    await client.query(
      'INSERT INTO audit_logs (id, actor_account_id, actor_role, action, target_type, target_id, details) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
      [makeId('AUD'), actor.id, actor.role,
       existing.rowCount ? 'DUPLICATE_REFERRAL_DISPUTE_OPENED' : 'REFERRAL_SUBMITTED',
       'referral', referralId, JSON.stringify({ ambassadorId: player.id, late, disputeGroupId })]
    );

    return { id: referralId, status: existing.rowCount ? 'disputed' : 'pending', disputed: Boolean(existing.rowCount), disputeGroupId };
  });
}

async function decideReferral(referralId, decision, note, actor) {
  if (!['approve', 'reject'].includes(decision)) {
    throw Object.assign(new Error('Choose approve or reject.'), { status: 400 });
  }

  return withTransaction(async client => {
    const result = await client.query('SELECT * FROM referral_submissions WHERE id = $1 FOR UPDATE', [referralId]);
    const referral = result.rows[0];
    if (!referral) throw Object.assign(new Error('Referral not found.'), { status: 404 });
    if (referral.status !== 'pending') {
      throw Object.assign(new Error('This referral has already been decided or is under dispute.'), { status: 409 });
    }

    if (decision === 'reject') {
      await client.query(
        "UPDATE referral_submissions SET status = 'rejected', verified_by = $2, verified_at = now(), decision_note = $3 WHERE id = $1",
        [referralId, actor.id, clean(note)]
      );
      await client.query(
        "INSERT INTO audit_logs (id, actor_account_id, actor_role, action, target_type, target_id, details) VALUES ($1,$2,$3,'REFERRAL_REJECTED','referral',$4,$5::jsonb)",
        [makeId('AUD'), actor.id, actor.role, referralId, JSON.stringify({ note: clean(note) })]
      );
      return { id: referralId, status: 'rejected' };
    }

    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [referral.customer_phone_lookup_hash]);
    const duplicate = await client.query(
      "SELECT id FROM referral_submissions WHERE customer_phone_lookup_hash = $1 AND status = 'verified' AND id <> $2 LIMIT 1",
      [referral.customer_phone_lookup_hash, referralId]
    );
    if (duplicate.rowCount) {
      throw Object.assign(new Error('A verified referral already exists for this customer.'), { status: 409 });
    }

    const playerResult = await client.query('SELECT id, status FROM players WHERE id = $1 FOR UPDATE', [referral.ambassador_player_id]);
    const player = playerResult.rows[0];
    if (!player) throw Object.assign(new Error('Ambassador not found.'), { status: 404 });
    if (player.status !== 'active') {
      throw Object.assign(new Error('This player is suspended. New XP and commission awards are paused.'), { status: 423 });
    }

    const pause = await client.query("SELECT setting_value FROM system_settings WHERE setting_key = 'globalPause'");
    if (pause.rows[0]?.setting_value === true) {
      throw Object.assign(new Error('Global Pause prevents new awards.'), { status: 423 });
    }

    const seasonResult = await client.query(
      "SELECT id FROM seasons WHERE status IN ('active','closed_pending_approval') AND $1::timestamptz BETWEEN starts_at AND ends_at ORDER BY starts_at DESC LIMIT 1",
      [referral.submitted_at]
    );
    const seasonId = seasonResult.rows[0]?.id || null;

    await client.query(
      "UPDATE referral_submissions SET status = 'verified', verified_at = now(), verified_by = $2, decision_note = $3 WHERE id = $1",
      [referralId, actor.id, clean(note)]
    );
    await client.query(
      "INSERT INTO xp_transactions (id, player_id, season_id, referral_id, amount, transaction_type, idempotency_key, actor_account_id) VALUES ($1,$2,$3,$4,100,'referral_verified',$5,$6)",
      [makeId('XP'), player.id, seasonId, referralId, 'referral-approved:' + referralId, actor.id]
    );
    await client.query(
      "INSERT INTO commission_transactions (id, player_id, referral_id, amount, transaction_type, status, idempotency_key, actor_account_id) VALUES ($1,$2,$3,1,'earned','outstanding',$4,$5)",
      [makeId('COM'), player.id, referralId, 'commission-earned:' + referralId, actor.id]
    );

    if (seasonId) {
      await client.query(
        'INSERT INTO player_season_stats (season_id, player_id, seasonal_xp, verified_referrals, last_xp_reached_at) VALUES ($1,$2,100,1,now()) ON CONFLICT (season_id, player_id) DO UPDATE SET seasonal_xp = player_season_stats.seasonal_xp + 100, verified_referrals = player_season_stats.verified_referrals + 1, last_xp_reached_at = now()',
        [seasonId, player.id]
      );
    }

    const lifetime = await client.query('SELECT COALESCE(SUM(amount),0)::int AS xp FROM xp_transactions WHERE player_id = $1', [player.id]);
    const referralCount = await client.query(
      "SELECT COUNT(*)::int AS total FROM referral_submissions WHERE ambassador_player_id = $1 AND status = 'verified'",
      [player.id]
    );
    const lifetimeXP = lifetime.rows[0].xp;
    const count = referralCount.rows[0].total;
    const rank = lifetimeXP >= 3000 ? 'Mythic' : lifetimeXP >= 2000 ? 'Grandmaster' : lifetimeXP >= 1000 ? 'Master' : lifetimeXP >= 500 ? 'Veteran' : 'Rookie';

    const milestones = [['FIRST_BLOOD', 1], ['ON_FIRE', 5], ['CAMPUS_LEGEND', 30]];
    for (const [code, threshold] of milestones) {
      if (count === threshold) {
        await client.query(
          'INSERT INTO achievements (id, player_id, achievement_code, season_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [makeId('ACH'), player.id, code, seasonId]
        );
        await client.query(
          "INSERT INTO notifications (id, player_id, channel, category, message) VALUES ($1,$2,'in_app','achievement',$3)",
          [makeId('N'), player.id, 'Achievement unlocked: ' + code.replace(/_/g, ' ') + '.']
        );
      }
    }

    await client.query(
      "INSERT INTO notifications (id, player_id, channel, category, message) VALUES ($1,$2,'in_app','referral_verified',$3)",
      [makeId('N'), player.id, 'Referral verified: +100 XP and GH₵1 commission. Lifetime rank: ' + rank + '.']
    );
    await client.query(
      "INSERT INTO audit_logs (id, actor_account_id, actor_role, action, target_type, target_id, details) VALUES ($1,$2,$3,'REFERRAL_APPROVED','referral',$4,$5::jsonb)",
      [makeId('AUD'), actor.id, actor.role, referralId, JSON.stringify({ playerId: player.id, xp: 100, commission: 1, seasonId })]
    );

    return { id: referralId, status: 'verified', playerId: player.id, xpAwarded: 100, commissionAwarded: 1, lifetimeXP, verifiedReferrals: count };
  });
}


async function resolveReferralDispute(disputeGroupId, winnerReferralId, note, actor) {
  if (!actor || actor.role !== 'founder') {
    throw Object.assign(new Error('Only the Founder can make the final referral dispute decision.'), { status: 403 });
  }
  if (!clean(disputeGroupId) || !clean(winnerReferralId)) {
    throw Object.assign(new Error('Select a dispute and the winning referral.'), { status: 400 });
  }

  return withTransaction(async client => {
    const claimsResult = await client.query(
      'SELECT * FROM referral_submissions WHERE dispute_group_id = $1 ORDER BY submitted_at FOR UPDATE',
      [clean(disputeGroupId)]
    );
    const claims = claimsResult.rows;
    const winner = claims.find(row => row.id === clean(winnerReferralId));
    if (!winner || claims.length < 2 || claims.some(row => row.status !== 'disputed')) {
      throw Object.assign(new Error('Dispute or selected claim not found, or the dispute is no longer open.'), { status: 404 });
    }

    // Lock all affected players in stable order to avoid conflicting concurrent resolutions.
    const playerIds = [...new Set(claims.map(row => row.ambassador_player_id))].sort();
    const playersResult = await client.query(
      'SELECT id, status FROM players WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE',
      [playerIds]
    );
    const players = new Map(playersResult.rows.map(row => [row.id, row]));

    const priorAwards = await client.query(
      "SELECT referral_id, player_id, season_id, amount FROM xp_transactions WHERE referral_id = ANY($1::text[]) AND transaction_type = 'referral_verified'",
      [claims.map(row => row.id)]
    );
    const priorCommissions = await client.query(
      "SELECT referral_id, player_id, amount FROM commission_transactions WHERE referral_id = ANY($1::text[]) AND transaction_type = 'earned'",
      [claims.map(row => row.id)]
    );
    const xpByReferral = new Map(priorAwards.rows.map(row => [row.referral_id, row]));
    const commissionByReferral = new Map(priorCommissions.rows.map(row => [row.referral_id, row]));

    // Never resolve a dispute if any claim has only one side of its reward ledger.
    for (const claim of claims) {
      if (xpByReferral.has(claim.id) !== commissionByReferral.has(claim.id)) {
        throw new Error('A disputed claim has incomplete XP or commission records; manual review is required.');
      }
    }

    const winnerHasXp = xpByReferral.has(winner.id);
    const winnerHasCommission = commissionByReferral.has(winner.id);
    if (winnerHasXp !== winnerHasCommission) {
      throw new Error('Referral reward records are inconsistent; manual review is required before resolving this dispute.');
    }
    const winnerAlreadyRewarded = winnerHasXp && winnerHasCommission;
    const winningPlayer = players.get(winner.ambassador_player_id);
    if (!winningPlayer || (!winnerAlreadyRewarded && winningPlayer.status !== 'active')) {
      throw Object.assign(new Error('The selected ambassador is suspended or unavailable. Review the account before awarding this referral.'), { status: 423 });
    }

    for (const loser of claims.filter(row => row.id !== winner.id)) {
      const xpAward = xpByReferral.get(loser.id);
      if (xpAward) {
        await client.query(
          "INSERT INTO xp_transactions (id, player_id, season_id, referral_id, amount, transaction_type, idempotency_key, actor_account_id, note) VALUES ($1,$2,$3,$4,$5,'dispute_reversal',$6,$7,$8)",
          [makeId('XP'), xpAward.player_id, xpAward.season_id, loser.id, -Math.abs(Number(xpAward.amount)),
           'dispute-reversal:' + loser.id, actor.id, clean(note) || 'Founder dispute resolution']
        );
        if (xpAward.season_id) {
          await client.query(
            'UPDATE player_season_stats SET seasonal_xp = GREATEST(0, seasonal_xp - $3), verified_referrals = GREATEST(0, verified_referrals - 1) WHERE season_id = $1 AND player_id = $2',
            [xpAward.season_id, xpAward.player_id, Math.abs(Number(xpAward.amount))]
          );
        }
      }
      const earned = commissionByReferral.get(loser.id);
      if (earned) {
        await client.query(
          "INSERT INTO commission_transactions (id, player_id, referral_id, amount, transaction_type, status, idempotency_key, actor_account_id, note) VALUES ($1,$2,$3,$4,'reversal','reconciled',$5,$6,$7)",
          [makeId('COM'), earned.player_id, loser.id, -Math.abs(Number(earned.amount)),
           'commission-reversal:' + loser.id, actor.id, clean(note) || 'Founder dispute resolution']
        );
      }
      await client.query(
        "UPDATE referral_submissions SET status = 'rejected', rewards_held = FALSE, resolved_at = now(), resolved_by = $2, decision_note = $3 WHERE id = $1",
        [loser.id, actor.id, clean(note) || 'Not selected after Founder dispute review']
      );
      await client.query(
        "INSERT INTO notifications (id, player_id, channel, category, message) VALUES ($1,$2,'in_app','referral_dispute',$3)",
        [makeId('N'), loser.ambassador_player_id, 'Founder review has resolved the customer referral dispute. This claim was not selected.']
      );
    }

    if (!winnerAlreadyRewarded) {
      const pause = await client.query("SELECT setting_value FROM system_settings WHERE setting_key = 'globalPause'");
      if (pause.rows[0]?.setting_value === true) {
        throw Object.assign(new Error('Global Pause prevents new XP and commission awards. The dispute remains open for later resolution.'), { status: 423 });
      }
      const seasonResult = await client.query(
        "SELECT id FROM seasons WHERE status IN ('active','closed_pending_approval') AND $1::timestamptz BETWEEN starts_at AND ends_at ORDER BY starts_at DESC LIMIT 1",
        [winner.submitted_at]
      );
      const seasonId = seasonResult.rows[0]?.id || null;
      await client.query(
        "INSERT INTO xp_transactions (id, player_id, season_id, referral_id, amount, transaction_type, idempotency_key, actor_account_id, note) VALUES ($1,$2,$3,$4,100,'referral_verified',$5,$6,$7)",
        [makeId('XP'), winner.ambassador_player_id, seasonId, winner.id,
         'referral-approved:' + winner.id, actor.id, 'Awarded after Founder dispute resolution']
      );
      await client.query(
        "INSERT INTO commission_transactions (id, player_id, referral_id, amount, transaction_type, status, idempotency_key, actor_account_id, note) VALUES ($1,$2,$3,1,'earned','outstanding',$4,$5,$6)",
        [makeId('COM'), winner.ambassador_player_id, winner.id,
         'commission-earned:' + winner.id, actor.id, 'Awarded after Founder dispute resolution']
      );
      if (seasonId) {
        await client.query(
          'INSERT INTO player_season_stats (season_id, player_id, seasonal_xp, verified_referrals, last_xp_reached_at) VALUES ($1,$2,100,1,now()) ON CONFLICT (season_id, player_id) DO UPDATE SET seasonal_xp = player_season_stats.seasonal_xp + 100, verified_referrals = player_season_stats.verified_referrals + 1, last_xp_reached_at = now()',
          [seasonId, winner.ambassador_player_id]
        );
      }
      await client.query(
        "INSERT INTO notifications (id, player_id, channel, category, message) VALUES ($1,$2,'in_app','referral_verified',$3)",
        [makeId('N'), winner.ambassador_player_id, 'Founder review awarded your disputed referral: +100 XP and GH₵1 commission.']
      );
    }

    await client.query(
      "UPDATE referral_submissions SET status = 'verified', rewards_held = FALSE, verified_at = COALESCE(verified_at, now()), verified_by = $2, resolved_at = now(), resolved_by = $2, decision_note = $3 WHERE id = $1",
      [winner.id, actor.id, clean(note) || 'Selected after Founder dispute review']
    );
    await client.query(
      "INSERT INTO audit_logs (id, actor_account_id, actor_role, action, target_type, target_id, details) VALUES ($1,$2,$3,'REFERRAL_DISPUTE_RESOLVED','referral_dispute',$4,$5::jsonb)",
      [makeId('AUD'), actor.id, actor.role, disputeGroupId,
       JSON.stringify({ winnerReferralId: winner.id, claimIds: claims.map(row => row.id), note: clean(note), reversedClaims: claims.filter(row => row.id !== winner.id).map(row => row.id) })]
    );

    return { disputeGroupId, winnerReferralId: winner.id, rejectedReferralIds: claims.filter(row => row.id !== winner.id).map(row => row.id) };
  });
}

module.exports = { submitReferral, decideReferral, resolveReferralDispute };

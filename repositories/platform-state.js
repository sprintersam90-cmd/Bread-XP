'use strict';

const { getPool } = require('../db');

const RANKS = [
  { name: 'Rookie', min: 0 },
  { name: 'Veteran', min: 500 },
  { name: 'Master', min: 1000 },
  { name: 'Grandmaster', min: 2000 },
  { name: 'Mythic', min: 3000 }
];

function rankFor(xp) {
  return [...RANKS].reverse().find(rank => Number(xp || 0) >= rank.min) || RANKS[0];
}

function publicPlayer(row, finance = false) {
  const player = {
    id: row.id,
    firstName: row.show_first_name ? row.first_name : 'Anonymous',
    username: row.gaming_username,
    campus: row.campus,
    referralCode: row.referral_code,
    invitationCode: row.invitation_code,
    status: row.status,
    lifetimeXP: Number(row.lifetime_xp || 0),
    seasonalXP: Number(row.seasonal_xp || 0),
    verifiedReferrals: Number(row.verified_referrals || 0),
    createdAt: row.created_at
  };
  if (finance) {
    player.commissionEarned = Number(row.commission_earned || 0);
    player.commissionPaid = Number(row.commission_paid || 0);
    player.commissionDebt = 0;
  }
  return player;
}

async function getPlatformState(actor) {
  if (!actor || !actor.id) throw Object.assign(new Error('Please sign in.'), { status: 401 });
  const pool = getPool();
  const playerRole = actor.role === 'player';
  const finance = ['finance_admin', 'founder'].includes(actor.role);
  const founder = actor.role === 'founder';
  const support = ['support_admin', 'founder'].includes(actor.role);

  const [seasonResult, playersResult, referralsResult, settingsResult, notificationResult,
    achievementResult, seasonListResult, suspensionResult, appealResult, batchResult,
    prizeResult, contributionResult, auditResult, usersResult] = await Promise.all([
    pool.query("SELECT * FROM seasons WHERE status = 'active' ORDER BY starts_at DESC LIMIT 1"),
    pool.query(`
      SELECT p.*, COALESCE(x.lifetime_xp,0)::int AS lifetime_xp,
             COALESCE(ss.seasonal_xp,0)::int AS seasonal_xp,
             COALESCE(ss.verified_referrals,0)::int AS verified_referrals,
             CASE WHEN $1::boolean THEN COALESCE(c.earned,0)::numeric ELSE 0 END AS commission_earned,
             CASE WHEN $1::boolean THEN COALESCE(c.paid,0)::numeric ELSE 0 END AS commission_paid
        FROM players p
        LEFT JOIN LATERAL (SELECT SUM(amount) AS lifetime_xp FROM xp_transactions WHERE player_id=p.id) x ON TRUE
        LEFT JOIN player_season_stats ss ON ss.player_id=p.id AND ss.season_id=(SELECT id FROM seasons WHERE status='active' LIMIT 1)
        LEFT JOIN LATERAL (SELECT SUM(amount) FILTER (WHERE transaction_type='earned') AS earned,
                                  SUM(amount) FILTER (WHERE transaction_type='paid' AND status='processed') AS paid
                             FROM commission_transactions WHERE player_id=p.id) c ON TRUE
       ORDER BY p.created_at`, [finance]),
    pool.query(`
      SELECT r.*, p.gaming_username AS ambassador_username
        FROM referral_submissions r JOIN players p ON p.id=r.ambassador_player_id
       ORDER BY r.submitted_at DESC LIMIT 500`),
    pool.query('SELECT setting_key, setting_value FROM system_settings'),
    actor.playerId ? pool.query('SELECT * FROM notifications WHERE player_id=$1 ORDER BY created_at DESC LIMIT 100', [actor.playerId]) : Promise.resolve({rows:[]}),
    actor.playerId ? pool.query('SELECT * FROM achievements WHERE player_id=$1 ORDER BY awarded_at DESC', [actor.playerId]) : Promise.resolve({rows:[]}),
    pool.query('SELECT * FROM seasons ORDER BY season_number DESC'),
    support ? pool.query('SELECT * FROM suspensions ORDER BY suspended_at DESC') : Promise.resolve({ rows: [] }),
    support ? pool.query('SELECT * FROM suspension_appeals ORDER BY submitted_at DESC') : Promise.resolve({ rows: [] }),
    finance ? pool.query('SELECT * FROM payment_batches ORDER BY created_at DESC') : Promise.resolve({ rows: [] }),
    pool.query(`SELECT COALESCE(SUM(reserve_allocation),0)::numeric AS contributed FROM prize_contributions`),
    finance ? pool.query('SELECT * FROM prize_contributions ORDER BY recorded_at DESC') : Promise.resolve({ rows: [] }),
    founder ? pool.query('SELECT * FROM audit_logs ORDER BY occurred_at DESC LIMIT 150') : Promise.resolve({ rows: [] }),
    founder ? pool.query('SELECT accounts.id, accounts.username, accounts.role, accounts.display_name, players.id AS player_id FROM accounts LEFT JOIN players ON players.account_id=accounts.id ORDER BY accounts.created_at') : Promise.resolve({ rows: [] })
  ]);


  const batchIds=batchResult.rows.map(row=>row.id);
  const batchItems=batchIds.length?await pool.query(
    `SELECT i.*,p.gaming_username FROM payment_batch_items i JOIN players p ON p.id=i.player_id
      WHERE i.batch_id=ANY($1::text[]) ORDER BY i.batch_id,i.player_id`,[batchIds]
  ):{rows:[]};
  const batches=batchResult.rows.map(row=>({
    id:row.id,status:row.status,total:Number(row.total_amount),paidTotal:Number(row.paid_amount||0),
    heldAmount:Number(row.held_amount||0),createdAt:row.created_at,approvedAt:row.approved_at,
    processedAt:row.processed_at,evidence:row.evidence_reference,
    items:batchItems.rows.filter(item=>item.batch_id===row.id).map(item=>({
      id:item.id,playerId:item.player_id,player:item.gaming_username,amount:Number(item.amount),
      channel:item.payment_method,status:item.status,providerReference:item.provider_reference,
      holdReason:item.failure_reason
    }))
  }));
  const seasons=seasonListResult.rows.map(row=>({
    id:row.id,number:row.season_number,name:row.name,startAt:row.starts_at,endAt:row.ends_at,
    status:row.status,closedAt:row.closed_at,approvedAt:row.founder_approved_at
  }));
  const notifications=notificationResult.rows.map(row=>({
    id:row.id,type:row.category,message:row.message,at:row.created_at,readAt:row.read_at
  }));
  const appeals=appealResult.rows.map(row=>({
    id:row.id,playerId:row.player_id,reason:row.statement,at:row.submitted_at,status:row.status,
    decidedAt:row.decided_at,decidedBy:row.decided_by,decisionNote:row.decision_note
  }));
  const suspensions=suspensionResult.rows.map(row=>({
    id:row.id,playerId:row.player_id,reason:row.reason,at:row.suspended_at,by:row.suspended_by,
    permanent:row.is_permanent,appealDeadline:row.appeal_deadline,liftedAt:row.lifted_at
  }));
  const audit=auditResult.rows.map(row=>({
    id:row.id,actor:row.actor_account_id||'system',role:row.actor_role,action:row.action,
    target:row.target_id,details:row.details,at:row.occurred_at
  }));
  const contributions=contributionResult.rows.map(row=>({
    id:row.id,grossProfit:Number(row.gross_profit),referralCommissions:Number(row.referral_commissions),
    operatingCosts:Number(row.operating_costs),contribution:Number(row.contribution),
    allocation:Number(row.reserve_allocation),at:row.recorded_at,createdBy:row.recorded_by
  }));
  const players = playersResult.rows.map(row => publicPlayer(row, finance));
  const board = players.filter(p => p.status === 'active').sort((a,b) =>
    b.seasonalXP-a.seasonalXP || a.createdAt-b.createdAt || b.verifiedReferrals-a.verifiedReferrals
  ).map((p,index) => ({ ...p, rankName: rankFor(p.lifetimeXP).name, position: index+1 }));
  const own = actor.playerId ? playersResult.rows.find(p => p.id === actor.playerId) : null;
  let ownProfile=null;
  if(own){const {decryptSensitive}=require('../security');ownProfile={paymentMethod:own.preferred_payment_method,paymentNumber:own.payment_details_ciphertext?decryptSensitive(own.payment_details_ciphertext):'',notifications:own.notification_preferences||{inApp:true,whatsapp:false,email:false}};}
  let ownProfile=null;
  if(own){const {decryptSensitive}=require('../security');ownProfile={paymentMethod:own.preferred_payment_method,paymentNumber:own.payment_details_ciphertext?decryptSensitive(own.payment_details_ciphertext):'',notifications:own.notification_preferences||{inApp:true,whatsapp:false,email:false}};}
  const referralPhones = ['founder','verification_admin','support_admin'].includes(actor.role);
  let referrals = referralsResult.rows;
  if (playerRole) referrals = referrals.filter(r => r.ambassador_player_id === actor.playerId);
  else if (actor.role === 'distributor') referrals = referrals.filter(r => r.submitted_by === actor.id);
  referrals = referrals.map(r => ({
    id:r.id, customerName:r.customer_name, customerPhone:referralPhones ? require('../security').decryptSensitive(r.customer_phone_ciphertext) : 'PRIVATE',
    ambassadorId:r.ambassador_player_id, ambassadorUsername:r.ambassador_username,
    referralCode:r.referral_code, campus:r.campus, purchaseLoaves:r.purchase_loaves,
    purchaseAmount:Number(r.purchase_amount), purchaseAt:r.purchase_at, submittedAt:r.submitted_at,
    status:r.status, isLate:r.is_late, evidenceType:r.evidence_type,
    evidenceReference:r.evidence_reference, evidence:r.evidence_reference, rewardsHeld:r.rewards_held,
    disputeGroupId:r.dispute_group_id, disputeId:r.dispute_group_id, decisionNote:r.decision_note
  }));
  const settings = Object.fromEntries(settingsResult.rows.map(r => [r.setting_key, r.setting_value]));
  const lifetime = own ? Number(own.lifetime_xp || 0) : 0;
  const seasonal = own ? Number(own.seasonal_xp || 0) : 0;
  const nextRank = RANKS.find(r => r.min > lifetime) || null;
  const contributed = Number(prizeResult.rows[0]?.contributed || 0);
  const committed = finance ? await pool.query("SELECT COALESCE(SUM(award_value),0)::numeric AS amount FROM championship_awards WHERE status IN ('claimable','claimed','held')") : { rows:[{amount:0}] };

  return {
    user:{ id:actor.id, username:actor.username, role:actor.role, displayName:actor.displayName },
    player:own ? {
      ...publicPlayer(own), ...ownProfile, rank:rankFor(lifetime).name, seasonalRank:rankFor(seasonal).name,
      nextRank, commissionBalance:Math.max(0,Number(own.commission_earned||0)-Number(own.commission_paid||0))
    } : null,
    season:seasonResult.rows[0] ? {id:seasonResult.rows[0].id,name:seasonResult.rows[0].name,startAt:seasonResult.rows[0].starts_at,endAt:seasonResult.rows[0].ends_at,status:seasonResult.rows[0].status} : null,
    players, leaderboard:board, referrals,
    users:usersResult.rows.map(u=>({id:u.id,username:u.username,role:u.role,displayName:u.display_name,playerId:u.player_id})),
    paymentBatches:batches,
    prizeReserve:Math.max(0,contributed-Number(committed.rows[0]?.amount||0)),
    prizeLedger:[], contributions,
    audit, notifications,
    achievements:achievementResult.rows.map(row=>({id:row.id,playerId:row.player_id,name:row.achievement_code,at:row.awarded_at})), settings, seasons,
    suspensions, appeals
  };
}

module.exports = { getPlatformState, rankFor, publicPlayer };

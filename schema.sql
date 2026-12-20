-- Bread XP production PostgreSQL schema (reference baseline)
-- Apply only to a new database after review. This is not connected to the local JSON prototype.

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('founder','verification_admin','support_admin','finance_admin','distributor','player')),
  display_name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE players (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL UNIQUE REFERENCES accounts(id),
  first_name TEXT NOT NULL,
  gaming_username TEXT NOT NULL UNIQUE,
  phone_ciphertext BYTEA NOT NULL,
  phone_lookup_hash TEXT NOT NULL UNIQUE,
  campus TEXT NOT NULL,
  referral_code TEXT NOT NULL UNIQUE,
  invitation_code TEXT NOT NULL UNIQUE,
  invited_by_player_id TEXT REFERENCES players(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','permanently_banned')),
  preferred_payment_method TEXT NOT NULL CHECK (preferred_payment_method IN ('MTN MoMo','Telecel Cash','AT Money','Bank transfer')),
  payment_details_ciphertext BYTEA,
  show_first_name BOOLEAN NOT NULL DEFAULT TRUE,
  notification_preferences JSONB NOT NULL DEFAULT '{"inApp":true,"whatsapp":false,"email":false}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE seasons (
  id TEXT PRIMARY KEY,
  season_number INTEGER NOT NULL UNIQUE CHECK (season_number > 0),
  name TEXT NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('scheduled','active','closed_pending_approval','certified','cancelled')),
  closed_at TIMESTAMPTZ,
  founder_approved_at TIMESTAMPTZ,
  created_by TEXT NOT NULL REFERENCES accounts(id),
  CHECK (ends_at > starts_at)
);
CREATE UNIQUE INDEX one_active_bread_xp_season ON seasons ((status)) WHERE status = 'active';

CREATE TABLE player_season_stats (
  season_id TEXT NOT NULL REFERENCES seasons(id),
  player_id TEXT NOT NULL REFERENCES players(id),
  seasonal_xp INTEGER NOT NULL DEFAULT 0 CHECK (seasonal_xp >= 0),
  verified_referrals INTEGER NOT NULL DEFAULT 0 CHECK (verified_referrals >= 0),
  last_xp_reached_at TIMESTAMPTZ,
  PRIMARY KEY (season_id, player_id)
);

CREATE TABLE referral_submissions (
  id TEXT PRIMARY KEY,
  customer_name TEXT NOT NULL,
  customer_phone_ciphertext BYTEA NOT NULL,
  customer_phone_lookup_hash TEXT NOT NULL,
  ambassador_player_id TEXT NOT NULL REFERENCES players(id),
  referral_code TEXT NOT NULL,
  campus TEXT NOT NULL,
  purchase_loaves INTEGER NOT NULL CHECK (purchase_loaves > 0),
  purchase_amount NUMERIC(12,2) NOT NULL CHECK (purchase_amount > 0),
  purchase_at TIMESTAMPTZ NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_by TEXT NOT NULL REFERENCES accounts(id),
  evidence_type TEXT NOT NULL,
  evidence_reference TEXT,
  is_late BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL CHECK (status IN ('pending','verified','rejected','disputed')),
  dispute_group_id TEXT,
  rewards_held BOOLEAN NOT NULL DEFAULT FALSE,
  verified_at TIMESTAMPTZ,
  verified_by TEXT REFERENCES accounts(id),
  decision_note TEXT,
  resolved_at TIMESTAMPTZ,
  resolved_by TEXT REFERENCES accounts(id)
);
CREATE INDEX referral_customer_lookup_idx ON referral_submissions(customer_phone_lookup_hash);
CREATE INDEX referral_ambassador_status_idx ON referral_submissions(ambassador_player_id, status);
CREATE INDEX referral_pending_submitted_idx ON referral_submissions(submitted_at) WHERE status = 'pending';
CREATE UNIQUE INDEX one_verified_referral_per_customer ON referral_submissions(customer_phone_lookup_hash) WHERE status = 'verified';

CREATE TABLE xp_transactions (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id),
  season_id TEXT REFERENCES seasons(id),
  referral_id TEXT REFERENCES referral_submissions(id),
  amount INTEGER NOT NULL,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('referral_verified','dispute_reversal','founder_adjustment')),
  idempotency_key TEXT NOT NULL UNIQUE,
  reached_total_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_account_id TEXT REFERENCES accounts(id),
  note TEXT
);
CREATE INDEX xp_player_time_idx ON xp_transactions(player_id, reached_total_at);

CREATE TABLE commission_transactions (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id),
  referral_id TEXT REFERENCES referral_submissions(id),
  payment_batch_id TEXT,
  amount NUMERIC(12,2) NOT NULL,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('earned','paid','reversal','adjustment')),
  status TEXT NOT NULL CHECK (status IN ('outstanding','held','approved','processed','failed','reconciled')),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_account_id TEXT REFERENCES accounts(id),
  note TEXT
);
CREATE INDEX commission_player_status_idx ON commission_transactions(player_id, status);

CREATE TABLE payment_batches (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('awaiting_founder_approval','approved_for_processing','processing','processed','partially_held','failed')),
  total_amount NUMERIC(14,2) NOT NULL CHECK (total_amount >= 0),
  paid_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  held_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (held_amount >= 0),
  created_by TEXT NOT NULL REFERENCES accounts(id),
  approved_by TEXT REFERENCES accounts(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  evidence_reference TEXT
);
ALTER TABLE commission_transactions ADD CONSTRAINT commission_payment_batch_fk FOREIGN KEY (payment_batch_id) REFERENCES payment_batches(id);

CREATE TABLE payment_batch_items (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES payment_batches(id),
  player_id TEXT NOT NULL REFERENCES players(id),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  payment_method TEXT NOT NULL,
  payment_details_ciphertext BYTEA NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','processed','held','failed')),
  provider_reference TEXT,
  failure_reason TEXT,
  UNIQUE(batch_id, player_id)
);

CREATE TABLE prize_contributions (
  id TEXT PRIMARY KEY,
  gross_profit NUMERIC(14,2) NOT NULL CHECK (gross_profit >= 0),
  referral_commissions NUMERIC(14,2) NOT NULL CHECK (referral_commissions >= 0),
  operating_costs NUMERIC(14,2) NOT NULL CHECK (operating_costs >= 0),
  contribution NUMERIC(14,2) NOT NULL,
  allocation_rate NUMERIC(5,4) NOT NULL DEFAULT 0.1500 CHECK (allocation_rate = 0.1500),
  reserve_allocation NUMERIC(14,2) NOT NULL CHECK (reserve_allocation >= 0),
  recorded_by TEXT NOT NULL REFERENCES accounts(id),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source_reference TEXT
);

CREATE TABLE championship_awards (
  id TEXT PRIMARY KEY,
  season_id TEXT NOT NULL REFERENCES seasons(id),
  player_id TEXT NOT NULL REFERENCES players(id),
  category TEXT NOT NULL CHECK (category IN ('Veteran','Master','Grandmaster','Mythic','Overall')),
  seasonal_xp INTEGER NOT NULL,
  allocation_rate NUMERIC(5,4) NOT NULL,
  performance_factor NUMERIC(4,2) NOT NULL CHECK (performance_factor IN (0.50,0.75,1.00)),
  award_value NUMERIC(14,2) NOT NULL CHECK (award_value >= 0),
  cash_target NUMERIC(14,2) NOT NULL,
  product_cost_target NUMERIC(14,2) NOT NULL,
  recognition_cost_target NUMERIC(14,2) NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('estimated','confirmed','claimable','claimed','held')),
  founder_approved_by TEXT REFERENCES accounts(id),
  approved_at TIMESTAMPTZ,
  UNIQUE(season_id, category)
);

CREATE TABLE achievements (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id),
  achievement_code TEXT NOT NULL CHECK (achievement_code IN ('FIRST_BLOOD','ON_FIRE','CAMPUS_LEGEND','CHAMPION')),
  awarded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  season_id TEXT REFERENCES seasons(id),
  UNIQUE(player_id, achievement_code, season_id)
);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id),
  channel TEXT NOT NULL CHECK (channel IN ('in_app','whatsapp','email')),
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'queued' CHECK (delivery_status IN ('queued','sent','delivered','failed','read')),
  provider_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ
);

CREATE TABLE suspensions (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id),
  reason TEXT NOT NULL,
  is_permanent BOOLEAN NOT NULL DEFAULT FALSE,
  suspended_by TEXT NOT NULL REFERENCES accounts(id),
  suspended_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  appeal_deadline TIMESTAMPTZ NOT NULL,
  lifted_at TIMESTAMPTZ,
  lifted_by TEXT REFERENCES accounts(id)
);
CREATE TABLE suspension_appeals (
  id TEXT PRIMARY KEY,
  suspension_id TEXT NOT NULL REFERENCES suspensions(id),
  player_id TEXT NOT NULL REFERENCES players(id),
  statement TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','uphold','reinstate')),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  decided_by TEXT REFERENCES accounts(id),
  decision_note TEXT
);

CREATE TABLE system_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value JSONB NOT NULL,
  effective_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  changed_by TEXT NOT NULL REFERENCES accounts(id)
);
CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  actor_account_id TEXT REFERENCES accounts(id),
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_target_time_idx ON audit_logs(target_type, target_id, occurred_at DESC);
CREATE INDEX audit_actor_time_idx ON audit_logs(actor_account_id, occurred_at DESC);

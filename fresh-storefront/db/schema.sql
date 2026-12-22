-- Bread XP clean rebuild schema.
-- All objects are isolated in breadxp_v2; legacy public-schema tables are untouched.
CREATE SCHEMA IF NOT EXISTS breadxp_v2;
SET search_path TO breadxp_v2, public;

CREATE TABLE IF NOT EXISTS accounts (
  id BIGSERIAL PRIMARY KEY,
  customer_code TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  phone_ciphertext BYTEA NOT NULL,
  phone_lookup_hash TEXT UNIQUE NOT NULL,
  email TEXT,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS referral_profiles (
  account_id BIGINT PRIMARY KEY REFERENCES accounts(id),
  referral_code TEXT UNIQUE NOT NULL,
  referred_by_account_id BIGINT REFERENCES accounts(id),
  attribution_locked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (referred_by_account_id IS NULL OR referred_by_account_id <> account_id)
);
CREATE TABLE IF NOT EXISTS products (
  id BIGSERIAL PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  image_url TEXT,
  price_pesewas INTEGER CHECK (price_pesewas IS NULL OR price_pesewas >= 0),
  is_referral_eligible BOOLEAN NOT NULL DEFAULT FALSE,
  is_available BOOLEAN NOT NULL DEFAULT FALSE,
  on_hand INTEGER NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0 AND reserved <= on_hand),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS delivery_zones (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  fee_pesewas INTEGER NOT NULL CHECK (fee_pesewas >= 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS collection_points (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  location_description TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS orders (
  id BIGSERIAL PRIMARY KEY,
  order_code TEXT UNIQUE NOT NULL,
  account_id BIGINT REFERENCES accounts(id),
  customer_name TEXT NOT NULL,
  customer_phone_ciphertext BYTEA NOT NULL,
  customer_phone_lookup_hash TEXT NOT NULL,
  fulfilment_type TEXT NOT NULL CHECK (fulfilment_type IN ('delivery','collection')),
  delivery_zone_id BIGINT REFERENCES delivery_zones(id),
  delivery_address TEXT,
  collection_point_id BIGINT REFERENCES collection_points(id),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('momo','bank_transfer','cash')),
  payment_status TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending','confirmed','failed','refund_pending','refunded')),
  fulfilment_status TEXT NOT NULL DEFAULT 'placed' CHECK (fulfilment_status IN ('placed','preparing','ready','out_for_delivery','delivered','collected','cancelled','under_review')),
  subtotal_pesewas INTEGER NOT NULL CHECK (subtotal_pesewas >= 0),
  delivery_fee_pesewas INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_pesewas >= 0),
  total_pesewas INTEGER NOT NULL CHECK (total_pesewas >= 0),
  receipt_confirmed_at TIMESTAMPTZ,
  receipt_confirmed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS order_items (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id),
  product_id BIGINT NOT NULL REFERENCES products(id),
  product_name_snapshot TEXT NOT NULL,
  unit_price_pesewas INTEGER NOT NULL CHECK (unit_price_pesewas >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  line_total_pesewas INTEGER NOT NULL CHECK (line_total_pesewas >= 0)
);
CREATE TABLE IF NOT EXISTS payment_records (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id),
  method TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','confirmed','failed','refunded')),
  provider_reference TEXT,
  amount_pesewas INTEGER NOT NULL CHECK (amount_pesewas >= 0),
  verified_by TEXT,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS referral_commissions (
  id BIGSERIAL PRIMARY KEY,
  referrer_account_id BIGINT NOT NULL REFERENCES accounts(id),
  referred_account_id BIGINT NOT NULL REFERENCES accounts(id),
  qualifying_order_id BIGINT NOT NULL UNIQUE REFERENCES orders(id),
  rate_pesewas INTEGER NOT NULL CHECK (rate_pesewas >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','held','paid','reversed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at TIMESTAMPTZ,
  UNIQUE(referred_account_id)
);
CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  actor_account_id BIGINT REFERENCES accounts(id),
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO app_settings(setting_key,setting_value) VALUES
 ('referral_commission_pesewas','100'::jsonb),
 ('currency','"GHS"'::jsonb),
 ('require_verified_phone','true'::jsonb)
ON CONFLICT (setting_key) DO NOTHING;
INSERT INTO products(slug,name,description,is_referral_eligible,is_available)
VALUES ('fresh-bread','Fresh Bread','Freshly baked bread from Breadwinner Empire.',TRUE,FALSE)
ON CONFLICT (slug) DO NOTHING;
CREATE INDEX IF NOT EXISTS orders_customer_lookup_idx ON orders(customer_phone_lookup_hash);
CREATE INDEX IF NOT EXISTS orders_status_created_idx ON orders(fulfilment_status,created_at DESC);
CREATE INDEX IF NOT EXISTS commissions_referrer_status_idx ON referral_commissions(referrer_account_id,status);

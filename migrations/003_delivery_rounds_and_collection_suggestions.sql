-- Bread XP storefront delivery scheduling and customer-proposed collection points.
-- Applied to the development Neon branch; do not run against production without review.

CREATE TABLE IF NOT EXISTS breadxp_v2.collection_point_suggestions (
  id BIGSERIAL PRIMARY KEY,
  customer_name TEXT NOT NULL,
  customer_phone_ciphertext BYTEA NOT NULL,
  customer_phone_lookup_hash TEXT NOT NULL,
  suggested_name TEXT NOT NULL,
  location_description TEXT NOT NULL,
  delivery_round TEXT NOT NULL CHECK (delivery_round IN ('morning','evening')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  fee_pesewas INTEGER CHECK (fee_pesewas IS NULL OR fee_pesewas >= 0),
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE breadxp_v2.orders
  ADD COLUMN IF NOT EXISTS delivery_round TEXT,
  ADD COLUMN IF NOT EXISTS collection_suggestion_id BIGINT REFERENCES breadxp_v2.collection_point_suggestions(id),
  ADD COLUMN IF NOT EXISTS quote_status TEXT NOT NULL DEFAULT 'not_required',
  ADD COLUMN IF NOT EXISTS suggested_collection_location TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='orders_delivery_round_check' AND conrelid='breadxp_v2.orders'::regclass) THEN
    ALTER TABLE breadxp_v2.orders ADD CONSTRAINT orders_delivery_round_check
      CHECK (delivery_round IS NULL OR delivery_round IN ('morning','evening'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='orders_quote_status_check' AND conrelid='breadxp_v2.orders'::regclass) THEN
    ALTER TABLE breadxp_v2.orders ADD CONSTRAINT orders_quote_status_check
      CHECK (quote_status IN ('not_required','pending','accepted','declined'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS collection_suggestions_status_created_idx
  ON breadxp_v2.collection_point_suggestions(status,created_at DESC);

INSERT INTO breadxp_v2.delivery_zones(name,fee_pesewas,is_active)
VALUES ('CCTU campus and immediate surroundings',0,TRUE),
       ('Outside CCTU area (starting fee)',500,TRUE)
ON CONFLICT(name) DO UPDATE SET fee_pesewas=EXCLUDED.fee_pesewas,is_active=TRUE;

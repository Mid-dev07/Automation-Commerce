-- 0016_account_vault_and_archive.sql
-- Multi-product Account Vault, Permanent Sold Archive, Lifecycle Audit Events,
-- and Generator Sync Batch History inside D1 (seiton-transactions-prod).
-- Additive & idempotent: preserves all existing orders, catalog_products, and digital_stock_accounts.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS account_product_mappings (
  product_type TEXT PRIMARY KEY,
  sku TEXT NOT NULL COLLATE NOCASE,
  label TEXT NOT NULL,
  auto_deliver INTEGER NOT NULL DEFAULT 1 CHECK(auto_deliver IN (0,1)),
  warranty_days INTEGER NOT NULL DEFAULT 30 CHECK(warranty_days >= 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_account_mappings_sku
  ON account_product_mappings(sku, active);

CREATE TABLE IF NOT EXISTS account_inventory (
  account_id TEXT PRIMARY KEY,
  product_type TEXT NOT NULL,
  sku TEXT NOT NULL COLLATE NOCASE,
  email_hash TEXT NOT NULL UNIQUE,
  email_domain TEXT NOT NULL,
  email_masked TEXT NOT NULL DEFAULT '',
  account_label TEXT NOT NULL DEFAULT '',
  encrypted_payload TEXT NOT NULL,
  payload_nonce TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  batch_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'AVAILABLE'
    CHECK(status IN ('AVAILABLE','RESERVED','SOLD','INVALID','REVOKED')),
  sold_archive_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_account_inventory_avail
  ON account_inventory(product_type, status, created_at, account_id);

CREATE INDEX IF NOT EXISTS idx_account_inventory_sku_status
  ON account_inventory(sku, status, created_at);

CREATE INDEX IF NOT EXISTS idx_account_inventory_batch
  ON account_inventory(batch_id);

CREATE TABLE IF NOT EXISTS account_sold_archive (
  archive_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL UNIQUE,
  product_type TEXT NOT NULL,
  sku TEXT NOT NULL COLLATE NOCASE,
  sale_channel TEXT NOT NULL DEFAULT 'telegram_bot'
    CHECK(sale_channel IN ('telegram_bot','manual_admin','off_bot','warranty_replace')),
  order_id TEXT NOT NULL DEFAULT '',
  buyer_id TEXT NOT NULL DEFAULT '',
  buyer_name TEXT NOT NULL DEFAULT '',
  sale_price INTEGER NOT NULL DEFAULT 0 CHECK(sale_price >= 0),
  email_hash TEXT NOT NULL,
  email_masked TEXT NOT NULL DEFAULT '',
  account_label TEXT NOT NULL DEFAULT '',
  encrypted_payload TEXT NOT NULL,
  payload_nonce TEXT NOT NULL,
  delivered_at TEXT NOT NULL,
  warranty_until TEXT NOT NULL DEFAULT '',
  warranty_status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK(warranty_status IN ('ACTIVE','REPLACED','EXPIRED','VOID')),
  replaced_by_account_id TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sold_archive_order
  ON account_sold_archive(order_id);

CREATE INDEX IF NOT EXISTS idx_sold_archive_product
  ON account_sold_archive(product_type, delivered_at DESC);

CREATE INDEX IF NOT EXISTS idx_sold_archive_channel
  ON account_sold_archive(sale_channel, delivered_at DESC);

CREATE INDEX IF NOT EXISTS idx_sold_archive_buyer
  ON account_sold_archive(buyer_id, delivered_at DESC);

CREATE TABLE IF NOT EXISTS account_lifecycle_events (
  event_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  product_type TEXT NOT NULL DEFAULT '',
  event_type TEXT NOT NULL,
  from_status TEXT NOT NULL DEFAULT '',
  to_status TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT '',
  order_id TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_account_events_account
  ON account_lifecycle_events(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_account_events_created
  ON account_lifecycle_events(created_at DESC);

CREATE TABLE IF NOT EXISTS account_sync_batches (
  batch_id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'muke_generator',
  product_type TEXT NOT NULL,
  total_received INTEGER NOT NULL DEFAULT 0,
  added_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  actor TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_batches_created
  ON account_sync_batches(created_at DESC);

-- Seed default multi-product vault mappings (idempotent).
INSERT OR IGNORE INTO account_product_mappings
  (product_type, sku, label, auto_deliver, warranty_days, active, created_at, updated_at)
VALUES
  ('muse_1b', 'MUSE-1', 'Akun Muse 1B', 1, 30, 1, '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z'),
  ('muse_31b', 'MUSE-STARTER', 'Akun Muse 31B', 0, 30, 1, '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z'),
  ('muse_bisnis', 'MUSE-BISNIS', 'Paket Muse Bisnis (Full Setup)', 1, 30, 1, '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z');

-- Backfill existing legacy digital_stock_accounts into account_inventory (safe & idempotent).
INSERT OR IGNORE INTO account_inventory
  (account_id, product_type, sku, email_hash, email_domain, email_masked, account_label,
   encrypted_payload, payload_nonce, source, batch_id, status, created_at, updated_at)
SELECT
  s.stock_id,
  CASE WHEN s.category = 'muse_starter' THEN 'muse_1b' ELSE s.category END,
  CASE WHEN s.category = 'muse_starter' THEN 'MUSE-1' ELSE 'MUSE-BISNIS' END,
  s.email_hash,
  s.email_domain,
  '***@' || s.email_domain,
  CASE WHEN s.category = 'muse_starter' THEN 'Akun Muse 1B' ELSE 'Paket Muse Bisnis' END,
  s.encrypted_payload,
  s.payload_nonce,
  'legacy_backfill',
  'backfill_0016',
  CASE
    WHEN s.status = 'CLAIMED' THEN 'SOLD'
    WHEN s.status = 'REVOKED' THEN 'REVOKED'
    ELSE 'AVAILABLE'
  END,
  s.created_at,
  COALESCE(s.claimed_at, s.revoked_at, s.created_at)
FROM digital_stock_accounts s;

-- Backfill already-claimed accounts into account_sold_archive (safe & idempotent).
INSERT OR IGNORE INTO account_sold_archive
  (archive_id, account_id, product_type, sku, sale_channel, order_id, buyer_id, buyer_name,
   sale_price, email_hash, email_masked, account_label, encrypted_payload, payload_nonce,
   delivered_at, warranty_until, warranty_status, actor, notes, created_at, updated_at)
SELECT
  'arc_' || substr(replace(s.stock_id, 'stk_', ''), 1, 16),
  s.stock_id,
  CASE WHEN s.category = 'muse_starter' THEN 'muse_1b' ELSE s.category END,
  COALESCE(o.sku, CASE WHEN s.category = 'muse_starter' THEN 'MUSE-1' ELSE 'MUSE-BISNIS' END),
  'telegram_bot',
  COALESCE(s.claimed_order_id, ''),
  COALESCE(o.customer_id, ''),
  COALESCE(o.customer_name, ''),
  COALESCE(o.total, 0),
  s.email_hash,
  '***@' || s.email_domain,
  COALESCE(o.product_name, CASE WHEN s.category = 'muse_starter' THEN 'Akun Muse 1B' ELSE 'Paket Muse Bisnis' END),
  s.encrypted_payload,
  s.payload_nonce,
  COALESCE(s.claimed_at, s.created_at),
  '',
  'ACTIVE',
  'migration:0016-backfill',
  'Backfilled from legacy digital_stock_accounts',
  COALESCE(s.claimed_at, s.created_at),
  COALESCE(s.claimed_at, s.created_at)
FROM digital_stock_accounts s
LEFT JOIN orders o ON o.order_id = s.claimed_order_id
WHERE s.status = 'CLAIMED';

UPDATE account_inventory
SET sold_archive_id = (
  SELECT a.archive_id FROM account_sold_archive a WHERE a.account_id = account_inventory.account_id LIMIT 1
)
WHERE status = 'SOLD' AND sold_archive_id IS NULL;

INSERT OR IGNORE INTO app_meta(key, value, updated_at)
VALUES('account_vault_schema', '1', '2026-12-02T00:00:00.000Z');

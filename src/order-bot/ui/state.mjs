/**
 * KV-backed UI state, short-TTL store/catalog caches, and indexed D1 queries
 * for low-latency Telegram interactions (< 150ms cached, < 350ms D1-backed).
 */

import { parseCatalogProduct } from "../utils.mjs";

const CATALOG_MAPPING_TTL_SECONDS = 15 * 60;
const UI_MODE_TTL_SECONDS = 5 * 60;
const STORE_STATS_TTL_SECONDS = 90;
const CATALOG_SNAPSHOT_TTL_SECONDS = 60;
const BANNER_FILE_ID_TTL_SECONDS = 7 * 24 * 60 * 60;
const QRIS_MSG_TTL_SECONDS = 24 * 60 * 60;
const USER_LANG_TTL_SECONDS = 30 * 24 * 60 * 60;
const PENDING_PROOF_TTL_SECONDS = 2 * 60 * 60;

const PAID_SQL_STATUSES = "('DIBAYAR','DIPROSES','DIKIRIM','SELESAI','PAID','COMPLETED')";

function uiKv(env) {
  return env?.MUSE_KV || null;
}

export function runBackground(ctx, promise, eventName = "telegram_ui_bg") {
  const safe = Promise.resolve(promise).catch((error) => {
    console.warn(JSON.stringify({
      level: "warn",
      event: eventName,
      message: String(error?.message || error).slice(0, 180)
    }));
  });
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(safe);
  }
  return safe;
}

async function kvGetJson(env, key) {
  const kv = uiKv(env);
  if (!kv) return null;
  try {
    return await kv.get(key, "json");
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", event: "ui_kv_get_failed", key, message: String(error?.message || error).slice(0, 120) }));
    return null;
  }
}

async function kvPutJson(env, key, value, expirationTtl) {
  const kv = uiKv(env);
  if (!kv) return;
  try {
    await kv.put(key, JSON.stringify(value), { expirationTtl });
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", event: "ui_kv_put_failed", key, message: String(error?.message || error).slice(0, 120) }));
  }
}

async function kvDelete(env, key) {
  const kv = uiKv(env);
  if (!kv) return;
  try {
    await kv.delete(key);
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", event: "ui_kv_delete_failed", key, message: String(error?.message || error).slice(0, 120) }));
  }
}

export function getUiMode(env, userId) {
  return kvGetJson(env, "ui:mode:" + String(userId));
}

export function setUiMode(env, userId, modePayload) {
  return kvPutJson(env, "ui:mode:" + String(userId), modePayload, UI_MODE_TTL_SECONDS);
}

export function clearUiMode(env, userId) {
  return kvDelete(env, "ui:mode:" + String(userId));
}

export function getCatalogMapping(env, userId) {
  return kvGetJson(env, "ui:catalog:" + String(userId));
}

export function setCatalogMapping(env, userId, mapping) {
  return kvPutJson(env, "ui:catalog:" + String(userId), mapping, CATALOG_MAPPING_TTL_SECONDS);
}

export function getQrisMessageRef(env, orderId) {
  return kvGetJson(env, "ui:qris_msg:" + String(orderId));
}

export function setQrisMessageRef(env, orderId, ref) {
  return kvPutJson(env, "ui:qris_msg:" + String(orderId), ref, QRIS_MSG_TTL_SECONDS);
}

export function clearQrisMessageRef(env, orderId) {
  return kvDelete(env, "ui:qris_msg:" + String(orderId));
}

export async function getUserLang(env, userId) {
  if (!userId) return { lang: "id", chosen: false };
  const record = await kvGetJson(env, "ui:lang:" + String(userId));
  if (record && (record.lang === "id" || record.lang === "en")) {
    return { lang: record.lang, chosen: Boolean(record.chosen) };
  }
  return { lang: "id", chosen: false };
}

export function setUserLang(env, userId, lang) {
  const safe = String(lang || "").toLowerCase() === "en" ? "en" : "id";
  return kvPutJson(env, "ui:lang:" + String(userId), { lang: safe, chosen: true }, USER_LANG_TTL_SECONDS);
}

export function getPendingProofOrder(env, userId) {
  if (!userId) return Promise.resolve(null);
  return kvGetJson(env, "ui:proof_order:" + String(userId));
}

export function setPendingProofOrder(env, userId, orderId) {
  if (!userId || !orderId) return Promise.resolve();
  return kvPutJson(env, "ui:proof_order:" + String(userId), { orderId: String(orderId), updatedAt: Date.now() }, PENDING_PROOF_TTL_SECONDS);
}

export function clearPendingProofOrder(env, userId) {
  if (!userId) return Promise.resolve();
  return kvDelete(env, "ui:proof_order:" + String(userId));
}

function simpleUrlKey(url) {
  let hash = 2166136261;
  const text = String(url || "");
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return "ui:banner_file_id:" + (hash >>> 0).toString(16);
}

export function getBannerFileId(env, bannerUrl) {
  return kvGetJson(env, simpleUrlKey(bannerUrl));
}

export function setBannerFileId(env, bannerUrl, fileId) {
  if (!fileId) return Promise.resolve();
  return kvPutJson(env, simpleUrlKey(bannerUrl), { fileId, url: bannerUrl }, BANNER_FILE_ID_TTL_SECONDS);
}

export async function invalidateStoreUiCaches(env) {
  await Promise.all([
    kvDelete(env, "stats:store"),
    kvDelete(env, "ui:catalog_snapshot")
  ]);
}

/**
 * Aggregated store metrics for Beranda (/start). Cached in KV for 90s.
 * Uses 2 parallel single-pass SQL queries (0 N+1 queries).
 */
export async function getStoreStats(env, { bypassCache = false, ctx = null } = {}) {
  if (!bypassCache) {
    const cached = await kvGetJson(env, "stats:store");
    if (cached && typeof cached === "object") {
      return { stats: cached, cacheHit: true };
    }
  }
  const empty = { totalRevenue: 0, successTx: 0, soldUnits: 0, activeProducts: 0, totalUsers: 0 };
  if (!env?.DB) return { stats: empty, cacheHit: false };
  try {
    const [orderRow, prodRow] = await Promise.all([
      env.DB.prepare(
        "SELECT COUNT(*) AS success_tx, COALESCE(SUM(total),0) AS total_revenue, " +
        "COALESCE(SUM(quantity),0) AS sold_units, COUNT(DISTINCT customer_id) AS total_users " +
        "FROM orders WHERE UPPER(status) IN " + PAID_SQL_STATUSES
      ).first(),
      env.DB.prepare("SELECT COUNT(*) AS active_products FROM catalog_products WHERE active = 1").first()
    ]);
    const stats = {
      totalRevenue: Number(orderRow?.total_revenue || 0),
      successTx: Number(orderRow?.success_tx || 0),
      soldUnits: Number(orderRow?.sold_units || 0),
      activeProducts: Number(prodRow?.active_products || 0),
      totalUsers: Number(orderRow?.total_users || 0)
    };
    runBackground(ctx, kvPutJson(env, "stats:store", stats, STORE_STATS_TTL_SECONDS), "ui_stats_cache_put");
    return { stats, cacheHit: false };
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", event: "ui_store_stats_query_failed", message: String(error?.message || error).slice(0, 140) }));
    return { stats: empty, cacheHit: false };
  }
}

/**
 * Active catalog + sold unit counts + LIVE realtime stock directly from D1 (0 N+1).
 * Reads D1 directly (sub-millisecond) instead of eventually-consistent KV so Telegram
 * never displays stale stock after generator sync, checkout, manual take, or auto-expire.
 */
export async function getCatalogSnapshot(env, { ctx = null, fallbackRowsReader = null } = {}) {
  let items = [];
  if (env?.DB) {
    try {
      const readinessRow = await env.DB.prepare(
        "SELECT value FROM app_meta WHERE key = 'transaction_store_state' LIMIT 1"
      ).first();
      if (String(readinessRow?.value || "").toUpperCase() === "READY") {
        let vaultTableExists = false;
        try {
          const vt = await env.DB.prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='account_inventory' LIMIT 1"
          ).first();
          vaultTableExists = Boolean(vt?.name);
        } catch {}

        const sql = vaultTableExists
          ? "SELECT p.sku, p.name, p.price, " +
            "  CASE WHEN m.sku_upper IS NOT NULL AND (m.auto_deliver = 1 OR COALESCE(v.total_cnt, 0) > 0) " +
            "    THEN MAX(0, COALESCE(v.avail_cnt, 0) - COALESCE(r.reserved_qty, 0)) " +
            "    ELSE p.stock END AS live_stock, " +
            "  p.active, p.photo_url, p.description, COALESCE(s.sold_units, 0) AS sold_units " +
            "FROM catalog_products p " +
            "LEFT JOIN (SELECT UPPER(sku) AS sku_upper, MAX(auto_deliver) AS auto_deliver FROM account_product_mappings WHERE active = 1 GROUP BY UPPER(sku)) m ON UPPER(p.sku) = m.sku_upper " +
            "LEFT JOIN (SELECT UPPER(sku) AS sku_upper, SUM(CASE WHEN status='AVAILABLE' THEN 1 ELSE 0 END) AS avail_cnt, COUNT(*) AS total_cnt FROM account_inventory GROUP BY UPPER(sku)) v ON UPPER(p.sku) = v.sku_upper " +
            "LEFT JOIN (SELECT UPPER(sku) AS sku_upper, SUM(quantity) AS reserved_qty FROM orders WHERE stock_reserved = 1 AND UPPER(status) NOT IN ('DIBAYAR','DIPROSES','DIKIRIM','SELESAI','PAID','COMPLETED','DIBATALKAN','CANCELLED','CANCELED') GROUP BY UPPER(sku)) r ON UPPER(p.sku) = r.sku_upper " +
            "LEFT JOIN (SELECT UPPER(sku) AS sku_upper, SUM(quantity) AS sold_units FROM orders WHERE UPPER(status) IN " + PAID_SQL_STATUSES + " GROUP BY UPPER(sku)) s ON UPPER(p.sku) = s.sku_upper " +
            "WHERE p.active = 1 " +
            "ORDER BY p.name COLLATE NOCASE"
          : "SELECT p.sku, p.name, p.price, p.stock AS live_stock, p.active, p.photo_url, p.description, " +
            "COALESCE(s.sold_units, 0) AS sold_units " +
            "FROM catalog_products p " +
            "LEFT JOIN (" +
            "  SELECT UPPER(sku) AS sku_upper, SUM(quantity) AS sold_units " +
            "  FROM orders WHERE UPPER(status) IN " + PAID_SQL_STATUSES + " GROUP BY UPPER(sku)" +
            ") s ON UPPER(p.sku) = s.sku_upper " +
            "WHERE p.active = 1 " +
            "ORDER BY p.name COLLATE NOCASE";

        const result = await env.DB.prepare(sql).all();
        items = (result.results || []).map((row) => ({
          sku: String(row.sku || "").trim(),
          name: String(row.name || row.sku || "").trim(),
          price: Number(row.price || 0),
          stock: row.live_stock === null || row.live_stock === undefined ? null : Number(row.live_stock),
          active: Boolean(row.active),
          photoUrl: String(row.photo_url || "").trim(),
          description: String(row.description || "").trim(),
          soldUnits: Number(row.sold_units || 0)
        }));
        return { items, cacheHit: false };
      }
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "ui_catalog_snapshot_d1_failed", message: String(error?.message || error).slice(0, 140) }));
    }
  }

  if (typeof fallbackRowsReader === "function") {
    const rows = await fallbackRowsReader(env);
    items = (rows || [])
      .filter((r) => r?.[0])
      .map((r) => parseCatalogProduct(r))
      .filter((p) => p.active && p.priceValid && p.stockValid)
      .map((p) => ({ ...p, soldUnits: 0 }));
  }
  return { items, cacheHit: false };
}

/**
 * Paginated per-customer order history query (eliminates old 5,000-row scan).
 */
export async function listCustomerOrdersPage(env, customerId, page = 0, pageSize = 5) {
  const safePage = Math.max(0, Number(page) || 0);
  const safeSize = Math.max(1, Math.min(20, Number(pageSize) || 5));
  if (!env?.DB) return { orders: [], totalCount: 0, page: 0, totalPages: 1 };
  const [countRow, listResult] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM orders WHERE customer_id = ?").bind(String(customerId)).first(),
    env.DB.prepare(
      "SELECT order_id, sku, product_name, quantity, total, payment_method, status, payment_confirmation_status, receipt_code, created_at " +
      "FROM orders WHERE customer_id = ? ORDER BY created_ms DESC LIMIT ? OFFSET ?"
    ).bind(String(customerId), safeSize, safePage * safeSize).all()
  ]);
  const totalCount = Number(countRow?.cnt || 0);
  const totalPages = Math.max(1, Math.ceil(totalCount / safeSize));
  return {
    orders: listResult.results || [],
    totalCount,
    page: Math.min(safePage, totalPages - 1),
    totalPages
  };
}

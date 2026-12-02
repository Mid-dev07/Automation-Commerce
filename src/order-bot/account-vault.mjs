/**
 * Seiton.id Multi-Product Account Vault, Sold Archive & Realtime Inventory Engine.
 * Replaces manual Excel tracking with encrypted D1 tables:
 *   - account_product_mappings  (dynamic product_type <-> catalog SKU)
 *   - account_inventory         (primary pool of all created/available accounts)
 *   - account_sold_archive      (permanent archive of bot + manual off-bot sold accounts)
 *   - account_lifecycle_events  (immutable audit log of every stock transition)
 *   - account_sync_batches      (generator / CSV batch sync history)
 */

import { formatMuseAccountTxt } from "../../digital-products.mjs";

const BUILTIN_MAPPINGS = Object.freeze({
  muse_1b: Object.freeze({ product_type: "muse_1b", sku: "MUSE-1", label: "Akun Muse 1B", auto_deliver: 1, warranty_days: 30, active: 1 }),
  muse_31b: Object.freeze({ product_type: "muse_31b", sku: "MUSE-STARTER", label: "Akun Muse 31B", auto_deliver: 0, warranty_days: 30, active: 1 }),
  muse_bisnis: Object.freeze({ product_type: "muse_bisnis", sku: "MUSE-BISNIS", label: "Paket Muse Bisnis (Full Setup)", auto_deliver: 1, warranty_days: 30, active: 1 })
});

const PRODUCT_TYPE_ALIASES = Object.freeze({
  muse_starter: "muse_1b",
  "muse-1": "muse_1b",
  "muse1b": "muse_1b",
  "1b": "muse_1b",
  "muse-starter": "muse_31b",
  "muse31b": "muse_31b",
  "31b": "muse_31b",
  "muse-bisnis": "muse_bisnis"
});

const PAID_OR_CANCELLED_SQL = "('DIBAYAR','DIPROSES','DIKIRIM','SELESAI','PAID','COMPLETED','DIBATALKAN','CANCELLED','CANCELED')";
const ALLOWED_EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;

function clean(value, max = 300) {
  return String(value ?? "").trim().slice(0, max);
}

function nowIso() {
  return new Date().toISOString();
}

function addDaysIso(days) {
  const safeDays = Math.max(0, Number(days) || 0);
  if (!safeDays) return "";
  return new Date(Date.now() + safeDays * 86400 * 1000).toISOString();
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(String(value || ""));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function importVaultKey(env) {
  if (!env?.MUSE_STOCK_ENCRYPTION_KEY) throw new Error("MUSE_STOCK_ENCRYPTION_KEY_MISSING");
  const raw = base64ToBytes(env.MUSE_STOCK_ENCRYPTION_KEY);
  if (raw.length !== 32) throw new Error("MUSE_STOCK_ENCRYPTION_KEY_INVALID");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value))));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function encryptVaultPayload(env, obj) {
  const key = await importVaultKey(env);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    key,
    new TextEncoder().encode(JSON.stringify(obj))
  );
  return {
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
    nonce: bytesToBase64(nonce)
  };
}

async function decryptVaultPayload(env, ciphertext, nonceValue) {
  const key = await importVaultKey(env);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(nonceValue) },
    key,
    base64ToBytes(ciphertext)
  );
  return JSON.parse(new TextDecoder().decode(plaintext));
}

export function maskEmail(emailValue) {
  const email = clean(emailValue, 254).toLowerCase();
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const prefix = local.length <= 4 ? local.slice(0, 2) : local.slice(0, 4);
  return `${prefix}***@${domain}`;
}

export function normalizeVaultProductType(value) {
  const raw = clean(value, 48).toLowerCase().replace(/\s+/g, "_");
  const mapped = PRODUCT_TYPE_ALIASES[raw] || raw;
  if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(mapped)) {
    throw new Error("VAULT_PRODUCT_TYPE_INVALID");
  }
  return mapped;
}

export async function isAccountVaultReady(db) {
  if (!db) return false;
  try {
    const row = await db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='account_inventory' LIMIT 1"
    ).first();
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

export async function listVaultMappings(db) {
  if (await isAccountVaultReady(db)) {
    try {
      const res = await db.prepare(
        "SELECT product_type, sku, label, auto_deliver, warranty_days, active, created_at, updated_at " +
        "FROM account_product_mappings ORDER BY product_type"
      ).all();
      if (res.results?.length) {
        return res.results.map((r) => ({
          product_type: String(r.product_type),
          sku: String(r.sku).toUpperCase(),
          label: String(r.label),
          auto_deliver: Number(r.auto_deliver) === 1,
          warranty_days: Number(r.warranty_days || 0),
          active: Number(r.active) === 1,
          created_at: String(r.created_at || ""),
          updated_at: String(r.updated_at || "")
        }));
      }
    } catch {}
  }
  return Object.values(BUILTIN_MAPPINGS).map((m) => ({
    ...m,
    auto_deliver: Boolean(m.auto_deliver),
    active: Boolean(m.active)
  }));
}

export async function resolveVaultMapping(db, typeOrSku) {
  const raw = clean(typeOrSku, 48);
  if (!raw) return null;
  const upperSku = raw.toUpperCase();
  let normalizedType = "";
  try { normalizedType = normalizeVaultProductType(raw); } catch {}
  const mappings = await listVaultMappings(db);
  return (
    mappings.find((m) => m.product_type === normalizedType) ||
    mappings.find((m) => m.sku === upperSku) ||
    null
  );
}

export async function upsertVaultMapping(db, { product_type, sku, label, auto_deliver = true, warranty_days = 30, active = true }) {
  const pType = normalizeVaultProductType(product_type);
  const safeSku = clean(sku, 40).toUpperCase();
  const safeLabel = clean(label || pType, 100);
  const safeWarranty = Math.max(0, Math.min(3650, Math.floor(Number(warranty_days) || 0)));
  if (!/^[A-Z0-9._-]{1,40}$/.test(safeSku)) throw new Error("SKU_INVALID");
  const now = nowIso();
  await db.prepare(
    `INSERT INTO account_product_mappings(product_type, sku, label, auto_deliver, warranty_days, active, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(product_type) DO UPDATE SET
       sku=excluded.sku, label=excluded.label, auto_deliver=excluded.auto_deliver,
       warranty_days=excluded.warranty_days, active=excluded.active, updated_at=excluded.updated_at`
  ).bind(pType, safeSku, safeLabel, auto_deliver ? 1 : 0, safeWarranty, active ? 1 : 0, now, now).run();
  return resolveVaultMapping(db, pType);
}

/**
 * Parses accounts from JSON array OR CSV/pipe text lines.
 * Preserves invite_code, akun_muse, email, link_inbox, password, note.
 */
export function parseVaultAccountInput({ accounts, lines, defaultLabel = "Akun Digital" }) {
  const parsed = [];
  const seen = new Set();

  if (Array.isArray(accounts) && accounts.length) {
    if (accounts.length > 200) throw new Error("VAULT_BATCH_TOO_LARGE");
    for (let i = 0; i < accounts.length; i++) {
      const a = accounts[i] || {};
      const email = clean(a.email, 254).toLowerCase();
      if (!ALLOWED_EMAIL_RE.test(email)) throw new Error("VAULT_EMAIL_INVALID_" + (i + 1));
      if (seen.has(email)) continue;
      seen.add(email);
      const akunMuse = clean(a.akun_muse || a.akunMuse || a.account_label || a.label || defaultLabel, 120);
      const linkInbox = clean(a.link_inbox || a.linkInbox || "", 500);
      const password = String(a.password ?? "").trim().slice(0, 256);
      const inviteCode = clean(a.invite_code || a.inviteCode || "", 120);
      const note = clean(a.note || "", 300);
      if (linkInbox && !/^https:\/\/\S+/i.test(linkInbox)) {
        throw new Error("VAULT_LINK_INBOX_INVALID_" + (i + 1));
      }
      if (!linkInbox && !password) {
        throw new Error("VAULT_CREDENTIALS_REQUIRED_" + (i + 1));
      }
      parsed.push({ email, akunMuse, linkInbox, password, inviteCode, note });
    }
    return parsed;
  }

  const rawLines = String(lines ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!rawLines.length || rawLines.length > 200) throw new Error("VAULT_BATCH_INVALID");
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (i === 0 && /^(?:akun\s*muse|jenis\s*akun)\s*,\s*email\s*,\s*link\s*inbox/i.test(line)) continue;

    // CSV: jenis akun,email,link inbox[,invite_code]
    const csv = line.split(",").map((c) => c.trim());
    if (csv.length >= 3) {
      let emailIdx = -1;
      for (let j = 0; j < csv.length; j++) {
        if (ALLOWED_EMAIL_RE.test(csv[j])) { emailIdx = j; break; }
      }
      if (emailIdx >= 0 && csv[emailIdx + 1] && /^https:\/\/\S+/i.test(csv[emailIdx + 1])) {
        const email = csv[emailIdx].toLowerCase();
        if (seen.has(email)) continue;
        seen.add(email);
        const akunMuse = clean(emailIdx > 0 ? csv.slice(0, emailIdx).join(", ") : defaultLabel, 120);
        const linkInbox = clean(csv[emailIdx + 1], 500);
        const inviteCode = clean(csv[emailIdx + 2] || "", 120);
        parsed.push({ email, akunMuse, linkInbox, password: "", inviteCode, note: "" });
        continue;
      }
    }

    // Pipe: email|password|note  OR  label|email|link_inbox
    const parts = line.split("|").map((p) => p.trim());
    if (parts.length >= 3) {
      if (ALLOWED_EMAIL_RE.test(parts[1]) && /^https:\/\/\S+/i.test(parts[2])) {
        const email = parts[1].toLowerCase();
        if (seen.has(email)) continue;
        seen.add(email);
        parsed.push({
          email,
          akunMuse: clean(parts[0] || defaultLabel, 120),
          linkInbox: clean(parts[2], 500),
          password: "",
          inviteCode: clean(parts[3] || "", 120),
          note: ""
        });
        continue;
      }
      if (ALLOWED_EMAIL_RE.test(parts[0]) && parts[1].length >= 4) {
        const email = parts[0].toLowerCase();
        if (seen.has(email)) continue;
        seen.add(email);
        parsed.push({
          email,
          akunMuse: clean(parts[2] || defaultLabel, 120),
          linkInbox: "",
          password: parts[1].slice(0, 256),
          inviteCode: "",
          note: clean(parts.slice(2).join(" | "), 300)
        });
        continue;
      }
    }
    throw new Error("VAULT_LINE_" + (i + 1) + "_INVALID");
  }
  if (!parsed.length) throw new Error("VAULT_BATCH_INVALID");
  return parsed;
}

/**
 * Unconditionally recalculates live catalog_products.stock for a SKU from
 * account_inventory (AVAILABLE) minus active unpaid reserved orders.
 */
export async function syncVaultStockToCatalog(db, typeOrSku) {
  if (!(await isAccountVaultReady(db))) return null;
  const mapping = await resolveVaultMapping(db, typeOrSku);
  if (!mapping) return null;
  const now = nowIso();
  const [availRow, reservedRow] = await Promise.all([
    db.prepare(
      "SELECT COUNT(*) AS cnt FROM account_inventory WHERE UPPER(sku) = ? AND status = 'AVAILABLE'"
    ).bind(mapping.sku).first(),
    db.prepare(
      `SELECT COALESCE(SUM(quantity), 0) AS cnt FROM orders
       WHERE UPPER(sku) = ? AND stock_reserved = 1 AND UPPER(status) NOT IN ${PAID_OR_CANCELLED_SQL}`
    ).bind(mapping.sku).first()
  ]);
  const available = Number(availRow?.cnt || 0);
  const reserved = Number(reservedRow?.cnt || 0);
  const effectiveStock = Math.max(0, available - reserved);

  if (mapping.auto_deliver) {
    await db.prepare(
      "UPDATE catalog_products SET stock = ?, active = CASE WHEN ? > 0 THEN 1 ELSE 0 END, updated_at = ? WHERE UPPER(sku) = ?"
    ).bind(effectiveStock, effectiveStock, now, mapping.sku).run();
  } else {
    // Manual-fulfilled products (e.g. 31B): only overwrite stock when inventory records exist for this SKU
    const totalVaultRow = await db.prepare(
      "SELECT COUNT(*) AS cnt FROM account_inventory WHERE UPPER(sku) = ?"
    ).bind(mapping.sku).first();
    if (Number(totalVaultRow?.cnt || 0) > 0) {
      await db.prepare(
        "UPDATE catalog_products SET stock = ?, updated_at = ? WHERE UPPER(sku) = ?"
      ).bind(effectiveStock, now, mapping.sku).run();
    }
  }
  return { product_type: mapping.product_type, sku: mapping.sku, available, reserved, effective_stock: effectiveStock };
}

/**
 * Syncs all mapped SKUs unconditionally.
 */
export async function syncAllVaultStocksToCatalog(db) {
  if (!(await isAccountVaultReady(db))) return [];
  const mappings = await listVaultMappings(db);
  const seenSkus = new Set();
  const out = [];
  for (const m of mappings) {
    if (seenSkus.has(m.sku)) continue;
    seenSkus.add(m.sku);
    const res = await syncVaultStockToCatalog(db, m.product_type);
    if (res) out.push(res);
  }
  return out;
}

/**
 * Ingests accounts from generator (muke.py), CSV import, or Admin manual form
 * into account_inventory + records batch + audit events + unconditionally syncs catalog_products.
 */
export async function ingestVaultAccounts(
  env,
  { productType = "muse_1b", accounts = null, lines = "", source = "muke_generator", actor = "system:muse-sync" }
) {
  if (!env?.DB) throw new Error("D1_BINDING_MISSING");
  const mapping = await resolveVaultMapping(env.DB, productType);
  if (!mapping) throw new Error("VAULT_PRODUCT_TYPE_NOT_MAPPED");

  const rows = parseVaultAccountInput({ accounts, lines, defaultLabel: mapping.label });
  const batchId = "bat_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const baseMs = Date.now();
  const now = new Date(baseMs).toISOString();
  const safeActor = clean(actor, 128);
  const safeSource = clean(source, 48) || "manual";

  const stmts = [];
  const insertedIds = [];
  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    const rowNow = new Date(baseMs + idx).toISOString();
    const emailHash = await sha256Hex(row.email);
    const encrypted = await encryptVaultPayload(env, {
      email: row.email,
      password: row.password,
      note: row.note,
      akunMuse: row.akunMuse,
      linkInbox: row.linkInbox,
      inviteCode: row.inviteCode
    });
    const accountId = "acc_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    insertedIds.push({ accountId, emailHash, domain: row.email.split("@")[1] || "" });

    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO account_inventory
         (account_id, product_type, sku, email_hash, email_domain, email_masked, account_label,
          encrypted_payload, payload_nonce, source, batch_id, status, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AVAILABLE', ?, ?)`
      ).bind(
        accountId,
        mapping.product_type,
        mapping.sku,
        emailHash,
        row.email.split("@")[1] || "",
        maskEmail(row.email),
        row.akunMuse,
        encrypted.ciphertext,
        encrypted.nonce,
        safeSource,
        batchId,
        rowNow,
        rowNow
      )
    );

    // Best-effort legacy mirror for muse_1b / muse_bisnis backward compatibility
    if (mapping.product_type === "muse_1b" || mapping.product_type === "muse_bisnis") {
      const legacyCategory = mapping.product_type === "muse_1b" ? "muse_starter" : "muse_bisnis";
      stmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO digital_stock_accounts
           (stock_id, category, email_hash, email_domain, encrypted_payload, payload_nonce, status, created_at)
           VALUES(?, ?, ?, ?, ?, ?, 'AVAILABLE', ?)`
        ).bind(
          accountId,
          legacyCategory,
          emailHash,
          row.email.split("@")[1] || "",
          encrypted.ciphertext,
          encrypted.nonce,
          rowNow
        )
      );
    }
  }

  const batchResults = await env.DB.batch(stmts);
  let added = 0;
  const eventStmts = [];
  const stride = (mapping.product_type === "muse_1b" || mapping.product_type === "muse_bisnis") ? 2 : 1;
  for (let i = 0; i < insertedIds.length; i++) {
    const changes = Number(batchResults[i * stride]?.meta?.changes || 0);
    if (changes === 1) {
      added += 1;
      eventStmts.push(
        env.DB.prepare(
          `INSERT INTO account_lifecycle_events
           (event_id, account_id, product_type, event_type, from_status, to_status, actor, order_id, meta_json, created_at)
           VALUES(?, ?, ?, 'CREATED', '', 'AVAILABLE', ?, '', ?, ?)`
        ).bind(
          "evt_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16),
          insertedIds[i].accountId,
          mapping.product_type,
          safeActor,
          JSON.stringify({ source: safeSource, batch_id: batchId }),
          now
        )
      );
    }
  }

  const duplicate = rows.length - added;
  eventStmts.push(
    env.DB.prepare(
      `INSERT INTO account_sync_batches
       (batch_id, source, product_type, total_received, added_count, duplicate_count, failed_count, actor, meta_json, created_at)
       VALUES(?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    ).bind(
      batchId,
      safeSource,
      mapping.product_type,
      rows.length,
      added,
      duplicate,
      safeActor,
      JSON.stringify({ sku: mapping.sku }),
      now
    )
  );
  if (eventStmts.length) await env.DB.batch(eventStmts);

  // ALWAYS sync live stock to catalog_products (even when added === 0!)
  const synced = await syncVaultStockToCatalog(env.DB, mapping.product_type);

  return {
    batch_id: batchId,
    product_type: mapping.product_type,
    category: mapping.product_type === "muse_1b" ? "muse_starter" : mapping.product_type,
    sku: mapping.sku,
    added,
    duplicate,
    available: synced?.available ?? 0,
    effective_stock: synced?.effective_stock ?? 0,
    actor: safeActor
  };
}

/**
 * Claims 1 FIFO AVAILABLE account for a paid Telegram order and moves it
 * permanently into account_sold_archive (idempotent by order_id).
 */
export async function claimVaultAccountForOrder(
  env,
  { sku, orderId, customerId = "", customerName = "", salePrice = 0, actor = "system:auto-deliver" }
) {
  if (!env?.DB) throw new Error("D1_BINDING_MISSING");
  const mapping = await resolveVaultMapping(env.DB, sku);
  if (!mapping) return null;

  const safeOrderId = clean(orderId, 80);
  // Idempotent lookup: if this order already has a sold archive record, return it without double-claiming!
  const existingArchive = await env.DB.prepare(
    "SELECT archive_id, account_id, encrypted_payload, payload_nonce FROM account_sold_archive WHERE order_id = ? LIMIT 1"
  ).bind(safeOrderId).first();
  if (existingArchive) {
    const creds = await decryptVaultPayload(env, existingArchive.encrypted_payload, existingArchive.payload_nonce);
    return {
      status: "CLAIMED",
      alreadyClaimed: true,
      archive_id: existingArchive.archive_id,
      account_id: existingArchive.account_id,
      product_type: mapping.product_type,
      sku: mapping.sku,
      credentials: creds
    };
  }

  const now = nowIso();
  const picked = await env.DB.prepare(
    `UPDATE account_inventory
     SET status = 'SOLD', updated_at = ?
     WHERE account_id = (
       SELECT account_id FROM account_inventory
       WHERE UPPER(sku) = ? AND status = 'AVAILABLE'
       ORDER BY created_at ASC, account_id ASC LIMIT 1
     )
     AND status = 'AVAILABLE'
     RETURNING account_id, product_type, sku, email_hash, email_masked, account_label, encrypted_payload, payload_nonce`
  ).bind(now, mapping.sku).all();

  const item = picked.results?.[0];
  if (!item) {
    return { status: "WAITING_STOCK", alreadyClaimed: false, credentials: null, product_type: mapping.product_type, sku: mapping.sku };
  }

  const archiveId = "arc_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const warrantyUntil = addDaysIso(mapping.warranty_days);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO account_sold_archive
       (archive_id, account_id, product_type, sku, sale_channel, order_id, buyer_id, buyer_name,
        sale_price, email_hash, email_masked, account_label, encrypted_payload, payload_nonce,
        delivered_at, warranty_until, warranty_status, actor, notes, created_at, updated_at)
       VALUES(?, ?, ?, ?, 'telegram_bot', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, '', ?, ?)`
    ).bind(
      archiveId,
      item.account_id,
      item.product_type,
      item.sku,
      safeOrderId,
      clean(customerId, 80),
      clean(customerName, 120),
      Math.max(0, Number(salePrice) || 0),
      item.email_hash,
      item.email_masked,
      item.account_label,
      item.encrypted_payload,
      item.payload_nonce,
      now,
      warrantyUntil,
      clean(actor, 128),
      now,
      now
    ),
    env.DB.prepare("UPDATE account_inventory SET sold_archive_id = ?, updated_at = ? WHERE account_id = ?")
      .bind(archiveId, now, item.account_id),
    env.DB.prepare(
      `INSERT INTO account_lifecycle_events
       (event_id, account_id, product_type, event_type, from_status, to_status, actor, order_id, meta_json, created_at)
       VALUES(?, ?, ?, 'SOLD_AUTO', 'AVAILABLE', 'SOLD', ?, ?, ?, ?)`
    ).bind(
      "evt_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16),
      item.account_id,
      item.product_type,
      clean(actor, 128),
      safeOrderId,
      JSON.stringify({ archive_id: archiveId, sale_channel: "telegram_bot" }),
      now
    ),
    // Keep legacy digital_stock_accounts aligned when matching row exists
    env.DB.prepare(
      "UPDATE digital_stock_accounts SET status = 'CLAIMED', claimed_order_id = ?, claimed_at = ? WHERE stock_id = ? AND status = 'AVAILABLE'"
    ).bind(safeOrderId, now, item.account_id)
  ]);

  await syncVaultStockToCatalog(env.DB, item.product_type);
  const credentials = await decryptVaultPayload(env, item.encrypted_payload, item.payload_nonce);
  return {
    status: "CLAIMED",
    alreadyClaimed: false,
    archive_id: archiveId,
    account_id: item.account_id,
    product_type: item.product_type,
    sku: item.sku,
    warranty_until: warrantyUntil,
    credentials
  };
}

/**
 * Takes 1 FIFO AVAILABLE account for manual/off-bot sale (replaces picking from Excel!),
 * archives it permanently into account_sold_archive, and updates live Telegram stock immediately.
 */
export async function takeManualVaultAccount(
  env,
  { productType = "muse_1b", buyerName = "", buyerId = "", salePrice = 0, saleChannel = "manual_admin", notes = "", actor = "admin" }
) {
  if (!env?.DB) throw new Error("D1_BINDING_MISSING");
  const mapping = await resolveVaultMapping(env.DB, productType);
  if (!mapping) throw new Error("VAULT_PRODUCT_TYPE_NOT_MAPPED");

  const safeChannel = ["manual_admin", "off_bot"].includes(saleChannel) ? saleChannel : "manual_admin";
  const now = nowIso();
  const picked = await env.DB.prepare(
    `UPDATE account_inventory
     SET status = 'SOLD', updated_at = ?
     WHERE account_id = (
       SELECT account_id FROM account_inventory
       WHERE product_type = ? AND status = 'AVAILABLE'
       ORDER BY created_at ASC, account_id ASC LIMIT 1
     )
     AND status = 'AVAILABLE'
     RETURNING account_id, product_type, sku, email_hash, email_masked, account_label, encrypted_payload, payload_nonce`
  ).bind(now, mapping.product_type).all();

  const item = picked.results?.[0];
  if (!item) throw new Error("VAULT_OUT_OF_STOCK");

  const archiveId = "arc_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const manualRef = "MAN-" + now.slice(0, 10).replace(/-/g, "") + "-" + crypto.randomUUID().slice(0, 6).toUpperCase();
  const warrantyUntil = addDaysIso(mapping.warranty_days);

  let effectivePrice = Math.max(0, Number(salePrice) || 0);
  if (!effectivePrice) {
    const prod = await env.DB.prepare("SELECT price FROM catalog_products WHERE UPPER(sku) = ? LIMIT 1")
      .bind(mapping.sku).first();
    effectivePrice = Math.max(0, Number(prod?.price || 0));
  }

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO account_sold_archive
       (archive_id, account_id, product_type, sku, sale_channel, order_id, buyer_id, buyer_name,
        sale_price, email_hash, email_masked, account_label, encrypted_payload, payload_nonce,
        delivered_at, warranty_until, warranty_status, actor, notes, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`
    ).bind(
      archiveId,
      item.account_id,
      item.product_type,
      item.sku,
      safeChannel,
      manualRef,
      clean(buyerId, 80),
      clean(buyerName || "Pembeli Manual", 120),
      effectivePrice,
      item.email_hash,
      item.email_masked,
      item.account_label,
      item.encrypted_payload,
      item.payload_nonce,
      now,
      warrantyUntil,
      clean(actor, 128),
      clean(notes, 300),
      now,
      now
    ),
    env.DB.prepare("UPDATE account_inventory SET sold_archive_id = ?, updated_at = ? WHERE account_id = ?")
      .bind(archiveId, now, item.account_id),
    env.DB.prepare(
      `INSERT INTO account_lifecycle_events
       (event_id, account_id, product_type, event_type, from_status, to_status, actor, order_id, meta_json, created_at)
       VALUES(?, ?, ?, 'SOLD_MANUAL', 'AVAILABLE', 'SOLD', ?, ?, ?, ?)`
    ).bind(
      "evt_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16),
      item.account_id,
      item.product_type,
      clean(actor, 128),
      manualRef,
      JSON.stringify({ archive_id: archiveId, sale_channel: safeChannel, buyer_name: clean(buyerName, 80) }),
      now
    ),
    env.DB.prepare(
      "UPDATE digital_stock_accounts SET status = 'CLAIMED', claimed_at = ? WHERE stock_id = ? AND status = 'AVAILABLE'"
    ).bind(now, item.account_id)
  ]);

  const synced = await syncVaultStockToCatalog(env.DB, mapping.product_type);
  const credentials = await decryptVaultPayload(env, item.encrypted_payload, item.payload_nonce);
  const txtContent = formatMuseAccountTxt({
    orderId: manualRef,
    jenisAkun: credentials.akunMuse || item.account_label || mapping.label,
    email: credentials.email,
    linkInbox: credentials.linkInbox || "-"
  });

  return {
    archive_id: archiveId,
    order_ref: manualRef,
    account_id: item.account_id,
    product_type: item.product_type,
    sku: item.sku,
    sale_price: effectivePrice,
    warranty_until: warrantyUntil,
    remaining_available: synced?.available ?? 0,
    effective_stock: synced?.effective_stock ?? 0,
    credentials,
    txt_content: txtContent
  };
}

/**
 * Warranty replacement: marks old archived account REPLACED, issues 1 fresh account,
 * links them together, and updates live stock.
 */
export async function replaceWarrantyVaultAccount(env, { archiveId, reason = "Klaim garansi", actor = "admin" }) {
  if (!env?.DB) throw new Error("D1_BINDING_MISSING");
  const oldArchive = await env.DB.prepare(
    "SELECT * FROM account_sold_archive WHERE archive_id = ? LIMIT 1"
  ).bind(clean(archiveId, 80)).first();
  if (!oldArchive) throw new Error("ARCHIVE_NOT_FOUND");
  if (oldArchive.warranty_status === "REPLACED") throw new Error("ARCHIVE_ALREADY_REPLACED");

  const now = nowIso();
  const picked = await env.DB.prepare(
    `UPDATE account_inventory
     SET status = 'SOLD', updated_at = ?
     WHERE account_id = (
       SELECT account_id FROM account_inventory
       WHERE product_type = ? AND status = 'AVAILABLE'
       ORDER BY created_at ASC, account_id ASC LIMIT 1
     )
     AND status = 'AVAILABLE'
     RETURNING account_id, product_type, sku, email_hash, email_masked, account_label, encrypted_payload, payload_nonce`
  ).bind(now, oldArchive.product_type).all();

  const fresh = picked.results?.[0];
  if (!fresh) throw new Error("VAULT_OUT_OF_STOCK");

  const newArchiveId = "arc_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE account_sold_archive SET warranty_status = 'REPLACED', replaced_by_account_id = ?, updated_at = ? WHERE archive_id = ?"
    ).bind(fresh.account_id, now, oldArchive.archive_id),
    env.DB.prepare(
      `INSERT INTO account_sold_archive
       (archive_id, account_id, product_type, sku, sale_channel, order_id, buyer_id, buyer_name,
        sale_price, email_hash, email_masked, account_label, encrypted_payload, payload_nonce,
        delivered_at, warranty_until, warranty_status, actor, notes, created_at, updated_at)
       VALUES(?, ?, ?, ?, 'warranty_replace', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`
    ).bind(
      newArchiveId,
      fresh.account_id,
      fresh.product_type,
      fresh.sku,
      oldArchive.order_id,
      oldArchive.buyer_id,
      oldArchive.buyer_name,
      fresh.email_hash,
      fresh.email_masked,
      fresh.account_label,
      fresh.encrypted_payload,
      fresh.payload_nonce,
      now,
      oldArchive.warranty_until || "",
      clean(actor, 128),
      clean("Pengganti " + oldArchive.archive_id + ": " + reason, 300),
      now,
      now
    ),
    env.DB.prepare("UPDATE account_inventory SET sold_archive_id = ?, updated_at = ? WHERE account_id = ?")
      .bind(newArchiveId, now, fresh.account_id),
    env.DB.prepare(
      `INSERT INTO account_lifecycle_events
       (event_id, account_id, product_type, event_type, from_status, to_status, actor, order_id, meta_json, created_at)
       VALUES(?, ?, ?, 'WARRANTY_REPLACE', 'AVAILABLE', 'SOLD', ?, ?, ?, ?)`
    ).bind(
      "evt_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16),
      fresh.account_id,
      fresh.product_type,
      clean(actor, 128),
      oldArchive.order_id,
      JSON.stringify({ replaced_archive_id: oldArchive.archive_id, new_archive_id: newArchiveId, reason: clean(reason, 120) }),
      now
    ),
    env.DB.prepare(
      "UPDATE digital_stock_accounts SET status = 'CLAIMED', claimed_at = ? WHERE stock_id = ? AND status = 'AVAILABLE'"
    ).bind(now, fresh.account_id)
  ]);

  const synced = await syncVaultStockToCatalog(env.DB, fresh.product_type);
  const credentials = await decryptVaultPayload(env, fresh.encrypted_payload, fresh.payload_nonce);
  const txtContent = formatMuseAccountTxt({
    orderId: oldArchive.order_id || newArchiveId,
    jenisAkun: credentials.akunMuse || fresh.account_label,
    email: credentials.email,
    linkInbox: credentials.linkInbox || "-"
  });

  return {
    old_archive_id: oldArchive.archive_id,
    new_archive_id: newArchiveId,
    account_id: fresh.account_id,
    order_id: oldArchive.order_id,
    buyer_id: oldArchive.buyer_id,
    remaining_available: synced?.available ?? 0,
    credentials,
    txt_content: txtContent
  };
}

/**
 * Updates an inventory account's status (AVAILABLE <-> INVALID / REVOKED) by account_id or email.
 */
export async function updateVaultAccountStatus(
  env,
  { accountId = "", email = "", productType = "", newStatus = "REVOKED", reason = "", actor = "admin" }
) {
  if (!env?.DB) throw new Error("D1_BINDING_MISSING");
  const targetStatus = clean(newStatus, 20).toUpperCase();
  if (!["AVAILABLE", "INVALID", "REVOKED"].includes(targetStatus)) {
    throw new Error("VAULT_STATUS_INVALID");
  }

  let row = null;
  if (accountId) {
    row = await env.DB.prepare("SELECT account_id, product_type, sku, status FROM account_inventory WHERE account_id = ? LIMIT 1")
      .bind(clean(accountId, 80)).first();
  } else if (email) {
    const emailHash = await sha256Hex(clean(email, 254).toLowerCase());
    row = await env.DB.prepare("SELECT account_id, product_type, sku, status FROM account_inventory WHERE email_hash = ? LIMIT 1")
      .bind(emailHash).first();
  }
  if (!row) return { updated: false, removed: false };
  if (row.status === "SOLD") throw new Error("CANNOT_MUTATE_SOLD_ACCOUNT");

  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("UPDATE account_inventory SET status = ?, updated_at = ? WHERE account_id = ?")
      .bind(targetStatus, now, row.account_id),
    env.DB.prepare(
      `INSERT INTO account_lifecycle_events
       (event_id, account_id, product_type, event_type, from_status, to_status, actor, order_id, meta_json, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, '', ?, ?)`
    ).bind(
      "evt_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16),
      row.account_id,
      row.product_type,
      targetStatus === "AVAILABLE" ? "RESTORED" : targetStatus === "INVALID" ? "MARKED_INVALID" : "REVOKED",
      row.status,
      targetStatus,
      clean(actor, 128),
      JSON.stringify({ reason: clean(reason, 160) }),
      now
    ),
    env.DB.prepare(
      "UPDATE digital_stock_accounts SET status = ?, revoked_at = ? WHERE stock_id = ? AND status <> 'CLAIMED'"
    ).bind(targetStatus === "AVAILABLE" ? "AVAILABLE" : "REVOKED", targetStatus === "AVAILABLE" ? null : now, row.account_id)
  ]);

  const synced = await syncVaultStockToCatalog(env.DB, row.product_type || productType);
  return {
    updated: true,
    removed: targetStatus !== "AVAILABLE",
    account_id: row.account_id,
    product_type: row.product_type,
    status: targetStatus,
    available: synced?.available ?? 0,
    effective_stock: synced?.effective_stock ?? 0
  };
}

/**
 * Reveals decrypted credentials for 1 specific account/archive item (owner-authenticated action only).
 */
export async function revealVaultCredentials(env, { accountId = "", archiveId = "" }) {
  if (!env?.DB) throw new Error("D1_BINDING_MISSING");
  let row = null;
  if (archiveId) {
    row = await env.DB.prepare(
      "SELECT archive_id, account_id, product_type, sku, order_id, buyer_name, encrypted_payload, payload_nonce FROM account_sold_archive WHERE archive_id = ? LIMIT 1"
    ).bind(clean(archiveId, 80)).first();
  } else if (accountId) {
    row = await env.DB.prepare(
      "SELECT account_id, product_type, sku, status, encrypted_payload, payload_nonce FROM account_inventory WHERE account_id = ? LIMIT 1"
    ).bind(clean(accountId, 80)).first();
  }
  if (!row) throw new Error("VAULT_RECORD_NOT_FOUND");
  const credentials = await decryptVaultPayload(env, row.encrypted_payload, row.payload_nonce);
  return {
    account_id: row.account_id,
    archive_id: row.archive_id || "",
    product_type: row.product_type,
    sku: row.sku,
    order_id: row.order_id || "",
    credentials,
    txt_content: formatMuseAccountTxt({
      orderId: row.order_id || row.account_id,
      jenisAkun: credentials.akunMuse || row.product_type,
      email: credentials.email,
      linkInbox: credentials.linkInbox || "-"
    })
  };
}

/**
 * Full overview for Web Admin Dashboard Vault & Archive tab (no plaintext credentials exposed).
 */
export async function getVaultOverview(env, { productType = "", status = "", search = "", limit = 40 } = {}) {
  if (!env?.DB) throw new Error("D1_BINDING_MISSING");
  if (!(await isAccountVaultReady(env.DB))) {
    return { ready: false, mappings: [], summary: [], inventory: [], sold_archive: [], batches: [], events: [] };
  }
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 40));
  const mappings = await listVaultMappings(env.DB);
  const [countsRes, reservedRes, catalogRes, batchesRes, eventsRes] = await Promise.all([
    env.DB.prepare(
      "SELECT product_type, status, COUNT(*) AS cnt FROM account_inventory GROUP BY product_type, status"
    ).all(),
    env.DB.prepare(
      `SELECT UPPER(sku) AS sku_upper, COALESCE(SUM(quantity), 0) AS reserved_qty
       FROM orders WHERE stock_reserved = 1 AND UPPER(status) NOT IN ${PAID_OR_CANCELLED_SQL}
       GROUP BY UPPER(sku)`
    ).all(),
    env.DB.prepare("SELECT sku, name, price, stock, active, updated_at FROM catalog_products").all(),
    env.DB.prepare("SELECT * FROM account_sync_batches ORDER BY created_at DESC LIMIT 15").all(),
    env.DB.prepare("SELECT * FROM account_lifecycle_events ORDER BY created_at DESC LIMIT 25").all()
  ]);

  const countMap = new Map();
  for (const r of countsRes.results || []) {
    const key = String(r.product_type);
    if (!countMap.has(key)) countMap.set(key, { AVAILABLE: 0, RESERVED: 0, SOLD: 0, INVALID: 0, REVOKED: 0 });
    countMap.get(key)[String(r.status)] = Number(r.cnt || 0);
  }
  const reservedBySku = new Map((reservedRes.results || []).map((r) => [String(r.sku_upper), Number(r.reserved_qty || 0)]));
  const catalogBySku = new Map((catalogRes.results || []).map((r) => [String(r.sku || "").toUpperCase(), r]));

  const summary = mappings.map((m) => {
    const counts = countMap.get(m.product_type) || { AVAILABLE: 0, RESERVED: 0, SOLD: 0, INVALID: 0, REVOKED: 0 };
    const reserved = reservedBySku.get(m.sku) || 0;
    const cat = catalogBySku.get(m.sku);
    return {
      product_type: m.product_type,
      sku: m.sku,
      label: m.label,
      auto_deliver: m.auto_deliver,
      warranty_days: m.warranty_days,
      available: counts.AVAILABLE,
      reserved,
      effective_stock: Math.max(0, counts.AVAILABLE - reserved),
      sold: counts.SOLD,
      invalid: counts.INVALID,
      revoked: counts.REVOKED,
      catalog_stock: cat ? (cat.stock == null ? null : Number(cat.stock)) : null,
      catalog_price: cat ? Number(cat.price || 0) : 0,
      catalog_active: cat ? Number(cat.active) === 1 : false
    };
  });

  const invConds = [];
  const invParams = [];
  if (productType) {
    invConds.push("product_type = ?");
    invParams.push(normalizeVaultProductType(productType));
  }
  if (status && ["AVAILABLE", "RESERVED", "SOLD", "INVALID", "REVOKED"].includes(status.toUpperCase())) {
    invConds.push("status = ?");
    invParams.push(status.toUpperCase());
  }
  if (search) {
    invConds.push("(account_id LIKE ? OR email_masked LIKE ? OR account_label LIKE ? OR batch_id LIKE ?)");
    const like = "%" + clean(search, 80) + "%";
    invParams.push(like, like, like, like);
  }
  const invWhere = invConds.length ? "WHERE " + invConds.join(" AND ") : "";
  const invRows = await env.DB.prepare(
    `SELECT account_id, product_type, sku, email_domain, email_masked, account_label, source, batch_id, status, sold_archive_id, created_at, updated_at
     FROM account_inventory ${invWhere} ORDER BY created_at DESC LIMIT ?`
  ).bind(...invParams, safeLimit).all();

  const arcConds = [];
  const arcParams = [];
  if (productType) {
    arcConds.push("product_type = ?");
    arcParams.push(normalizeVaultProductType(productType));
  }
  if (search) {
    arcConds.push("(archive_id LIKE ? OR order_id LIKE ? OR buyer_name LIKE ? OR buyer_id LIKE ? OR email_masked LIKE ?)");
    const like = "%" + clean(search, 80) + "%";
    arcParams.push(like, like, like, like, like);
  }
  const arcWhere = arcConds.length ? "WHERE " + arcConds.join(" AND ") : "";
  const arcRows = await env.DB.prepare(
    `SELECT archive_id, account_id, product_type, sku, sale_channel, order_id, buyer_id, buyer_name,
            sale_price, email_masked, account_label, delivered_at, warranty_until, warranty_status,
            replaced_by_account_id, actor, notes
     FROM account_sold_archive ${arcWhere} ORDER BY delivered_at DESC LIMIT ?`
  ).bind(...arcParams, safeLimit).all();

  return {
    ready: true,
    mappings,
    summary,
    inventory: invRows.results || [],
    sold_archive: arcRows.results || [],
    batches: batchesRes.results || [],
    events: eventsRes.results || []
  };
}

/**
 * Releases unpaid orders older than `expireMinutes` (default 30 min) that have no
 * uploaded proof and are still MENUNGGU_PEMBAYARAN, returning reserved stock to realtime pool.
 */
export async function expireStaleUnpaidOrders(env, { expireMinutes = 30, limit = 25, setOrderStatusFn } = {}) {
  if (!env?.DB || typeof setOrderStatusFn !== "function") return { checked: 0, expired: 0, order_ids: [] };
  const cutoffMs = Date.now() - Math.max(5, Number(expireMinutes) || 30) * 60 * 1000;
  const rows = await env.DB.prepare(
    `SELECT order_id, sku FROM orders
     WHERE UPPER(status) = 'MENUNGGU_PEMBAYARAN'
       AND COALESCE(UPPER(payment_confirmation_status), '') NOT IN ('MENUNGGU_VERIFIKASI', 'DISETUJUI')
       AND COALESCE(payment_proof_file_id, '') = ''
       AND created_ms <= ?
     ORDER BY created_ms ASC LIMIT ?`
  ).bind(cutoffMs, Math.min(50, Math.max(1, Number(limit) || 25))).all();

  const candidates = rows.results || [];
  const expiredIds = [];
  for (const row of candidates) {
    try {
      await setOrderStatusFn(env, String(row.order_id), "DIBATALKAN", "system:auto-expire-" + expireMinutes + "m");
      expiredIds.push(String(row.order_id));
    } catch {
      // Order may have been paid/updated concurrently; skip safely.
    }
  }
  if (expiredIds.length) {
    await syncAllVaultStocksToCatalog(env.DB);
  }
  return { checked: candidates.length, expired: expiredIds.length, order_ids: expiredIds };
}

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  digitalCategoryForSku,
  formatMuseAccountTxt,
  normalizeDigitalCategory,
  parseDigitalStockLines,
  parseMuseBusinessSetupInput,
  addDigitalStockD1,
  claimDigitalStockD1,
  deleteDigitalStockD1,
  createOtpPortalAccess
} from "../digital-products.mjs";

test("only the two documented stock categories are accepted", () => {
  assert.equal(normalizeDigitalCategory("MUSE_STARTER"), "muse_starter");
  assert.equal(normalizeDigitalCategory("muse_bisnis"), "muse_bisnis");
  assert.throws(() => normalizeDigitalCategory("otp_setup"), /DIGITAL_CATEGORY_INVALID/);
  assert.throws(() => normalizeDigitalCategory("unknown"), /DIGITAL_CATEGORY_INVALID/);
});

test("mass stock input validates domain, password and duplicates without logging credentials", () => {
  const rows = parseDigitalStockLines(
    "klien01@seiton.biz.id|SandiKuat#01|Garansi 3 hari\nklien02@usaha.biz.id|SandiKuat#02|Garansi 3 hari",
    "muse_starter"
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].email, "klien01@seiton.biz.id");
  assert.equal(rows[1].category, "muse_starter");
  assert.throws(() => parseDigitalStockLines("user@gmail.com|password123|note", "muse_starter"), /DIGITAL_STOCK_EMAIL_INVALID/);
  assert.throws(() => parseDigitalStockLines("user@seiton.biz.id|short|note", "muse_starter"), /DIGITAL_STOCK_PASSWORD_INVALID/);
  assert.throws(() => parseDigitalStockLines("a@seiton.biz.id|password123|x\na@seiton.biz.id|password456|y", "muse_starter"), /DIGITAL_STOCK_DUPLICATE_IN_BATCH/);
  assert.throws(() => parseDigitalStockLines("a@seiton.biz.id|password123|x", "otp_setup"), /DIGITAL_CATEGORY_INVALID/);
});

test("Muse Business onboarding accepts a token only in the documented SETUP format", () => {
  const parsed = parseMuseBusinessSetupInput("SETUP | Toko Maju | 123456:AbCdEfGhIjKlMnOpQrStUvWxYz123456789 | Jual sembako");
  assert.equal(parsed.businessName, "Toko Maju");
  assert.equal(parsed.telegramToken, "123456:AbCdEfGhIjKlMnOpQrStUvWxYz123456789");
  assert.equal(parsed.description, "Jual sembako");
  assert.throws(() => parseMuseBusinessSetupInput("SETUP | Toko | invalid-token | Jual sembako"), /DIGITAL_SETUP_TELEGRAM_TOKEN_INVALID/);
  assert.throws(() => parseMuseBusinessSetupInput("SETUP | Toko | 123456:AbCdEfGhIjKlMnOpQrStUvWxYz123456789"), /DIGITAL_SETUP_FORMAT_INVALID/);
});

test("stock insertion is blocked until Email Routing has been tested and enabled", async () => {
  await assert.rejects(
    addDigitalStockD1({}, "muse_starter", "test@seiton.biz.id|Password#123|test", "admin"),
    /OTP_EMAIL_ROUTING_NOT_READY/
  );
});

test("private mailbox links are blocked while Email Routing readiness is false", async () => {
  await assert.rejects(
    createOtpPortalAccess({ OTP_EMAIL_ROUTING_READY: "false" }, "test@seiton.biz.id", "INV-1", "123"),
    /OTP_EMAIL_ROUTING_NOT_READY/
  );
});

test("OTP portal URL must match the production private portal origin", async () => {
  const values = new Map();
  const env = {
    OTP_EMAIL_ROUTING_READY: "true",
    OTP_PORTAL_URL: "https://example.com",
    OTP_KV: { put: async (key,value,options) => values.set(key,{value,options}) }
  };
  await assert.rejects(
    createOtpPortalAccess(env, "test@seiton.biz.id", "INV-1", "123"),
    /OTP_PORTAL_URL_INVALID/
  );
});

test("Muse CSV (@seiton.my.id + direct linkInbox) syncs MUSE-1 only (not 31B), claims paid MUSE-1 order, formats readable .txt, and supports delete", async () => {
  assert.equal(digitalCategoryForSku("MUSE-1"), "muse_starter");
  assert.equal(digitalCategoryForSku("MUSE-STARTER"), null, "MUSE-STARTER (31B) must route directly to Admin, not 1B auto-stock");
  assert.equal(digitalCategoryForSku("MUSE-BISNIS"), "muse_bisnis");
  assert.equal(digitalCategoryForSku("G-001"), null);

  const formattedTxt = formatMuseAccountTxt({
    orderId: "SEI-20261201-ABC123",
    jenisAkun: "Akun Muse 1B",
    email: "a1b2c3d4@seiton.my.id",
    linkInbox: "https://mail.seiton.biz.id/inbox/a1b2c3d4"
  });
  assert.match(formattedTxt, /DETAIL AKUN MUSE/);
  assert.match(formattedTxt, /Order ID\s*:\s*SEI-20261201-ABC123/);
  assert.match(formattedTxt, /Jenis Akun\s*:\s*Akun Muse 1B/);
  assert.match(formattedTxt, /Email\s*:\s*a1b2c3d4@seiton\.my\.id/);
  assert.match(formattedTxt, /Link Inbox\s*:\s*https:\/\/mail\.seiton\.biz\.id\/inbox\/a1b2c3d4/);
  assert.doesNotMatch(formattedTxt, /jenis akun,email,link inbox/i);

  const parsed = parseDigitalStockLines(
    "jenis akun,email,link inbox\nMuse 1B,a1b2c3d4@seiton.my.id,https://mail.seiton.biz.id/inbox/a1b2c3d4",
    "muse_starter"
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].akunMuse, "Muse 1B");
  assert.equal(parsed[0].email, "a1b2c3d4@seiton.my.id");
  assert.equal(parsed[0].linkInbox, "https://mail.seiton.biz.id/inbox/a1b2c3d4");

  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0001_transaction_core.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/0010_digital_products.sql", import.meta.url), "utf8"));
  sqlite.exec(
    "INSERT INTO catalog_products(sku,name,price,stock,active,photo_url,description,updated_at) " +
    "VALUES('MUSE-1','Akun Muse 1B',10000,0,0,'','','2026-12-01T00:00:00.000Z')"
  );

  const runStmt = (sql, params) => {
    const stmt = sqlite.prepare(sql);
    if (/^\s*SELECT/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      return { success: true, results: stmt.all(...params), meta: { changes: 0 } };
    }
    const info = stmt.run(...params);
    return { success: true, results: [], meta: { changes: Number(info.changes || 0) } };
  };
  const makePrepared = (sql, params = []) => ({
    sql,
    params,
    bind(...next) { return makePrepared(sql, next); },
    async first(col) {
      const row = sqlite.prepare(sql).get(...params);
      if (!row) return null;
      return col ? row[col] : row;
    },
    async all() { return runStmt(sql, params); },
    async run() { return runStmt(sql, params); }
  });
  const db = {
    prepare: (sql) => makePrepared(sql, []),
    async batch(stmts) { return stmts.map((s) => runStmt(s.sql, s.params)); }
  };

  const keyB64 = Buffer.alloc(32, 7).toString("base64");
  const env = {
    DB: db,
    OTP_EMAIL_ROUTING_READY: "false",
    MUSE_STOCK_ENCRYPTION_KEY: keyB64
  };

  const added = await addDigitalStockD1(
    env,
    "muse_starter",
    "Muse 1B,a1b2c3d4@seiton.my.id,https://mail.seiton.biz.id/inbox/a1b2c3d4\nMuse 1B,b2c3d4e5@seiton.my.id,https://mail.seiton.biz.id/inbox/b2c3d4e5",
    "system:muse-sync"
  );
  assert.equal(added.added, 2);
  assert.equal(added.available, 2);

  const muse1AfterAdd = sqlite.prepare("SELECT stock, active FROM catalog_products WHERE sku='MUSE-1'").get();
  const starterAfterAdd = sqlite.prepare("SELECT stock, active FROM catalog_products WHERE sku='MUSE-STARTER'").get();
  assert.equal(Number(muse1AfterAdd.stock), 2);
  assert.equal(Number(muse1AfterAdd.active), 1);
  assert.equal(Number(starterAfterAdd.stock), 0, "MUSE-STARTER (31B) stock must remain untouched by 1B sync");

  // The batch can share a millisecond; production breaks ties by random stock_id.
  // Assign distinct times in this isolated SQLite fixture to exercise FIFO deterministically.
  sqlite.exec(
    "UPDATE digital_stock_accounts SET created_at = CASE " +
    "WHEN rowid = (SELECT MIN(rowid) FROM digital_stock_accounts) THEN '2026-11-30T23:59:58.000Z' " +
    "ELSE '2026-11-30T23:59:59.000Z' END"
  );

  // Paid MUSE-1 order claims 1 account from muse_starter pool and auto-decrements MUSE-1 stock to 1
  sqlite.exec(
    "INSERT INTO orders(order_id,idempotency_key,created_at,created_ms,channel,customer_id,customer_name,sku,product_name,quantity,unit_price,subtotal,shipping,total,payment_method,status,payment_confirmation_status,updated_at) " +
    "VALUES('ORD-MUSE1-TEST','idem-m1','2026-12-01T00:00:00Z',1000,'telegram','777','Buyer','MUSE-1','Akun Muse 1B',1,10000,10000,0,10000,'QRIS','DIBAYAR','DISETUJUI','2026-12-01T00:00:00Z')"
  );
  const claimed = await claimDigitalStockD1(env, "muse_starter", "ORD-MUSE1-TEST");
  assert.equal(claimed.status, "CLAIMED");
  assert.equal(claimed.credentials.akunMuse, "Muse 1B");
  assert.equal(claimed.credentials.linkInbox, "https://mail.seiton.biz.id/inbox/a1b2c3d4");

  const muse1AfterClaim = sqlite.prepare("SELECT stock, active FROM catalog_products WHERE sku='MUSE-1'").get();
  assert.equal(Number(muse1AfterClaim.stock), 1);

  const removed = await deleteDigitalStockD1(env, "muse_starter", "b2c3d4e5@seiton.my.id", "system:muse-sync");
  assert.equal(removed.removed, true);

  const muse1AfterDel = sqlite.prepare("SELECT stock, active FROM catalog_products WHERE sku='MUSE-1'").get();
  assert.equal(Number(muse1AfterDel.stock), 0);
  assert.equal(Number(muse1AfterDel.active), 0);
});

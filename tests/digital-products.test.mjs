import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  normalizeDigitalCategory,
  parseDigitalStockLines,
  parseMuseBusinessSetupInput,
  addDigitalStockD1,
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

test("Muse CSV (@seiton.my.id + direct linkInbox) syncs catalog_products stock & active state and supports delete", async () => {
  const parsed = parseDigitalStockLines(
    "akun muse,email,link inbox\nMuse Alpha,a1b2c3d4@seiton.my.id,https://mail.seiton.biz.id/inbox/a1b2c3d4",
    "muse_starter"
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].akunMuse, "Muse Alpha");
  assert.equal(parsed[0].email, "a1b2c3d4@seiton.my.id");
  assert.equal(parsed[0].linkInbox, "https://mail.seiton.biz.id/inbox/a1b2c3d4");

  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0001_transaction_core.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/0010_digital_products.sql", import.meta.url), "utf8"));

  const runStmt = (sql, params) => {
    const stmt = sqlite.prepare(sql);
    if (/^\s*SELECT/i.test(sql)) return { success: true, results: stmt.all(...params), meta: { changes: 0 } };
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
    async all() { return { success: true, results: sqlite.prepare(sql).all(...params) }; },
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
    "Muse Alpha,a1b2c3d4@seiton.my.id,https://mail.seiton.biz.id/inbox/a1b2c3d4",
    "system:muse-sync"
  );
  assert.equal(added.added, 1);
  assert.equal(added.available, 1);

  const prodAfterAdd = sqlite.prepare("SELECT stock, active FROM catalog_products WHERE sku='MUSE-STARTER'").get();
  assert.equal(Number(prodAfterAdd.stock), 1);
  assert.equal(Number(prodAfterAdd.active), 1);

  const removed = await deleteDigitalStockD1(env, "muse_starter", "a1b2c3d4@seiton.my.id", "system:muse-sync");
  assert.equal(removed.removed, true);

  const prodAfterDel = sqlite.prepare("SELECT stock, active FROM catalog_products WHERE sku='MUSE-STARTER'").get();
  assert.equal(Number(prodAfterDel.stock), 0);
  assert.equal(Number(prodAfterDel.active), 0);
});

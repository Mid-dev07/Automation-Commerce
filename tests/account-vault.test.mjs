import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  claimVaultAccountForOrder,
  expireStaleUnpaidOrders,
  getVaultOverview,
  ingestVaultAccounts,
  isAccountVaultReady,
  maskEmail,
  replaceWarrantyVaultAccount,
  revealVaultCredentials,
  takeManualVaultAccount,
  updateVaultAccountStatus,
  upsertVaultMapping
} from "../src/order-bot/account-vault.mjs";
import { getCatalogSnapshot } from "../src/order-bot/ui/state.mjs";

function createVaultTestDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const rel of [
    "../migrations/0001_transaction_core.sql",
    "../migrations/0009_admin_activity_audit.sql",
    "../migrations/0010_digital_products.sql",
    "../migrations/0013_payment_methods_and_bank_accounts.sql",
    "../migrations/0016_account_vault_and_archive.sql"
  ]) {
    sqlite.exec(readFileSync(new URL(rel, import.meta.url), "utf8"));
  }
  sqlite.exec(`
    INSERT OR REPLACE INTO app_meta(key, value, updated_at)
      VALUES ('transaction_store_state', 'READY', '2026-12-02T00:00:00Z');
    INSERT OR IGNORE INTO catalog_products(sku, name, price, stock, active, photo_url, description, updated_at)
      VALUES ('MUSE-1', 'Akun Muse 1B', 10000, 0, 0, '', 'Auto-deliver Muse 1B', '2026-12-02T00:00:00Z');
  `);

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
    async batch(stmts) {
      sqlite.exec("BEGIN");
      try {
        const out = stmts.map((s) => runStmt(s.sql, s.params));
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    }
  };
  const keyB64 = Buffer.alloc(32, 11).toString("base64");
  return { sqlite, db, env: { DB: db, MUSE_STOCK_ENCRYPTION_KEY: keyB64 } };
}

test("Account Vault E2E: ingest with invite_code, realtime D1 catalog stock, auto-claim archive, manual take, warranty replace, and status toggle", async () => {
  const { sqlite, db, env } = createVaultTestDb();
  assert.equal(await isAccountVaultReady(db), true);
  assert.equal(maskEmail("a1b2c3d4@seiton.my.id"), "a1b2***@seiton.my.id");

  // 1. Ingest 4 Muse 1B accounts (including invite_code!) + 1 duplicate
  const ing = await ingestVaultAccounts(env, {
    productType: "muse_starter",
    accounts: [
      { akun_muse: "Muse 1B", email: "acc01@seiton.my.id", link_inbox: "https://mail.seiton.biz.id/inbox/acc01", invite_code: "INV-01" },
      { akun_muse: "Muse 1B", email: "acc02@seiton.my.id", link_inbox: "https://mail.seiton.biz.id/inbox/acc02", invite_code: "INV-02" },
      { akun_muse: "Muse 1B", email: "acc03@seiton.my.id", link_inbox: "https://mail.seiton.biz.id/inbox/acc03", invite_code: "INV-03" },
      { akun_muse: "Muse 1B", email: "acc04@seiton.my.id", link_inbox: "https://mail.seiton.biz.id/inbox/acc04", invite_code: "INV-04" }
    ],
    source: "muke_generator",
    actor: "system:muse-sync"
  });
  assert.equal(ing.product_type, "muse_1b");
  assert.equal(ing.sku, "MUSE-1");
  assert.equal(ing.added, 4);
  assert.equal(ing.available, 4);
  assert.equal(ing.effective_stock, 4);

  // Re-sync identical accounts (added === 0) must still keep catalog stock synced!
  sqlite.exec("UPDATE catalog_products SET stock = 999 WHERE sku = 'MUSE-1'");
  const dupSync = await ingestVaultAccounts(env, {
    productType: "muse_starter",
    accounts: [{ akun_muse: "Muse 1B", email: "acc01@seiton.my.id", link_inbox: "https://mail.seiton.biz.id/inbox/acc01" }],
    source: "muke_generator",
    actor: "system:muse-sync"
  });
  assert.equal(dupSync.added, 0);
  assert.equal(dupSync.duplicate, 1);
  assert.equal(dupSync.effective_stock, 4, "Unconditional sync must overwrite drifted catalog stock even when added=0");

  // 2. Realtime Telegram getCatalogSnapshot reads live stock directly from D1 (no KV lag)
  const snap1 = await getCatalogSnapshot(env);
  const muse1 = snap1.items.find((i) => i.sku === "MUSE-1");
  assert.equal(muse1?.stock, 4);

  // 3. Bot auto-claim archives account into account_sold_archive and is idempotent by order_id
  const c1 = await claimVaultAccountForOrder(env, {
    sku: "MUSE-1",
    orderId: "ORD-BOT-1",
    customerId: "777",
    customerName: "Pembeli Bot",
    salePrice: 10000
  });
  assert.equal(c1.status, "CLAIMED");
  assert.equal(c1.alreadyClaimed, false);
  assert.equal(c1.credentials.email, "acc01@seiton.my.id");
  assert.equal(c1.credentials.inviteCode, "INV-01");

  const c1Repeat = await claimVaultAccountForOrder(env, { sku: "MUSE-1", orderId: "ORD-BOT-1" });
  assert.equal(c1Repeat.alreadyClaimed, true);
  assert.equal(c1Repeat.archive_id, c1.archive_id);

  // Live stock immediately drops to 3
  assert.equal((await getCatalogSnapshot(env)).items.find((i) => i.sku === "MUSE-1")?.stock, 3);

  // 4. Manual Admin take (off-bot sale) archives cleanly and drops live stock to 2
  const manual = await takeManualVaultAccount(env, {
    productType: "muse_1b",
    buyerName: "Budi WA",
    saleChannel: "manual_admin",
    notes: "QRIS luar bot",
    actor: "telegram:admin"
  });
  assert.equal(manual.credentials.email, "acc02@seiton.my.id");
  assert.match(manual.txt_content, /DETAIL AKUN MUSE/);
  assert.equal(manual.effective_stock, 2);
  assert.equal((await getCatalogSnapshot(env)).items.find((i) => i.sku === "MUSE-1")?.stock, 2);

  // 5. Warranty replace marks old archive REPLACED and issues acc03 (live stock -> 1)
  const rep = await replaceWarrantyVaultAccount(env, {
    archiveId: c1.archive_id,
    reason: "Akun suspend",
    actor: "web-admin"
  });
  assert.equal(rep.credentials.email, "acc03@seiton.my.id");
  assert.equal(rep.remaining_available, 1);

  const revealed = await revealVaultCredentials(env, { archiveId: rep.new_archive_id });
  assert.equal(revealed.credentials.email, "acc03@seiton.my.id");

  // 6. Marking acc04 INVALID drops live stock to 0, restoring brings back to 1
  const invRes = await updateVaultAccountStatus(env, {
    email: "acc04@seiton.my.id",
    newStatus: "INVALID",
    reason: "Gagal login",
    actor: "web-admin"
  });
  assert.equal(invRes.effective_stock, 0);

  const restoreRes = await updateVaultAccountStatus(env, {
    accountId: invRes.account_id,
    newStatus: "AVAILABLE",
    actor: "web-admin"
  });
  assert.equal(restoreRes.effective_stock, 1);

  // 7. Dynamic multi-product mapping works for new digital products (e.g. claude_pro)
  sqlite.exec(
    "INSERT INTO catalog_products(sku,name,price,stock,active,photo_url,description,updated_at) " +
    "VALUES('CLAUDE-1','Akun Claude Pro',120000,0,0,'','','2026-12-02T00:00:00Z')"
  );
  await upsertVaultMapping(db, {
    product_type: "claude_pro",
    sku: "CLAUDE-1",
    label: "Akun Claude Pro",
    auto_deliver: true,
    warranty_days: 30
  });
  const claudeIng = await ingestVaultAccounts(env, {
    productType: "claude_pro",
    lines: "claude01@seiton.my.id|SecretPass#123|Pro 1 Bulan",
    source: "web_admin_import",
    actor: "web-admin"
  });
  assert.equal(claudeIng.added, 1);
  assert.equal((await getCatalogSnapshot(env)).items.find((i) => i.sku === "CLAUDE-1")?.stock, 1);

  const overview = await getVaultOverview(env);
  assert.equal(overview.ready, true);
  assert.ok(overview.sold_archive.length >= 3);
  assert.ok(overview.batches.length >= 3);
  assert.ok(overview.events.length >= 7);
});

test("expireStaleUnpaidOrders cancels 30+ minute unpaid orders without proof and preserves fresh or proof-uploaded orders", async () => {
  const { sqlite, env } = createVaultTestDb();
  const now = Date.now();
  const oldMs = now - 35 * 60 * 1000;
  const freshMs = now - 5 * 60 * 1000;

  sqlite.exec(`
    INSERT INTO orders(order_id,idempotency_key,created_at,created_ms,channel,customer_id,customer_name,sku,product_name,quantity,unit_price,subtotal,shipping,total,payment_method,status,payment_confirmation_status,payment_proof_file_id,stock_reserved,updated_at)
    VALUES
      ('ORD-OLD-UNPAID','k-old','2026-12-02T00:00:00Z',${oldMs},'telegram','1','A','MUSE-1','Akun Muse 1B',1,10000,10000,0,10000,'QRIS','MENUNGGU_PEMBAYARAN','','',1,'2026-12-02T00:00:00Z'),
      ('ORD-OLD-WITH-PROOF','k-prf','2026-12-02T00:00:00Z',${oldMs},'telegram','2','B','MUSE-1','Akun Muse 1B',1,10000,10000,0,10000,'QRIS','MENUNGGU_PEMBAYARAN','MENUNGGU_VERIFIKASI','file_1',1,'2026-12-02T00:00:00Z'),
      ('ORD-FRESH-UNPAID','k-frs','2026-12-02T00:30:00Z',${freshMs},'telegram','3','C','MUSE-1','Akun Muse 1B',1,10000,10000,0,10000,'QRIS','MENUNGGU_PEMBAYARAN','','',1,'2026-12-02T00:30:00Z');
  `);

  const cancelled = [];
  const res = await expireStaleUnpaidOrders(env, {
    expireMinutes: 30,
    setOrderStatusFn: async (_env, orderId, status) => {
      cancelled.push({ orderId, status });
      sqlite.prepare("UPDATE orders SET status=?, stock_reserved=0 WHERE order_id=?").run(status, orderId);
    }
  });
  assert.equal(res.expired, 1);
  assert.deepEqual(res.order_ids, ["ORD-OLD-UNPAID"]);
  assert.deepEqual(cancelled, [{ orderId: "ORD-OLD-UNPAID", status: "DIBATALKAN" }]);
});

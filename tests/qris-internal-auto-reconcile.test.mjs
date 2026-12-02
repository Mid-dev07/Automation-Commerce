import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  crc16CcittFalse,
  encodeEmvTlv,
  detectQrisIssuer,
  evaluateQrisReceipt
} from "../qris.mjs";
import {
  parsePaymentAlertEmail,
  buildEmailMutationDedupeKey,
  isTrustedBankEmailSender
} from "../src/order-bot/payment-email-parser.mjs";
import {
  expireStaleQrisPaymentsD1,
  reconcileSingleQrisOrder,
  reconcilePendingQrisPayments
} from "../src/order-bot/qris-reconciler.mjs";
import {
  isPaddleOcrConfigured,
  getOcrAutoApproveMaxAmount,
  runPaddleReceiptOcr
} from "../src/order-bot/qris-ocr-client.mjs";

function makeQrisTemplate(tag26Value) {
  const body = encodeEmvTlv([
    { tag: "00", value: "01" },
    { tag: "01", value: "11" },
    { tag: "26", value: tag26Value },
    { tag: "52", value: "5499" },
    { tag: "53", value: "360" },
    { tag: "58", value: "ID" },
    { tag: "59", value: "SEITON STORE" },
    { tag: "60", value: "JAKARTA" }
  ]);
  const withCrc = body + "6304";
  const crc = crc16CcittFalse(withCrc).toString(16).toUpperCase().padStart(4, "0");
  return withCrc + crc;
}

test("detectQrisIssuer recommends STATIC_FALLBACK for GoPay Merchant and DYNAMIC for DANA", () => {
  const gopay = detectQrisIssuer(makeQrisTemplate("0014ID.CO.GOPAY.WWW0118936009140000012345"));
  assert.equal(gopay.issuer, "GOPAY_MERCHANT");
  assert.equal(gopay.recommendedMode, "STATIC_FALLBACK");
  assert.equal(gopay.supportsDynamicNotify, false);

  const dana = detectQrisIssuer(makeQrisTemplate("0012ID.DANA.WWW0118936009150000012345"));
  assert.equal(dana.issuer, "DANA");
  assert.equal(dana.recommendedMode, "DYNAMIC");
  assert.equal(dana.supportsDynamicNotify, true);

  const bca = detectQrisIssuer(makeQrisTemplate("0012ID.CO.BCA.WWW0118936000140000012345"));
  assert.equal(bca.issuer, "BCA");
});

test("evaluateQrisReceipt enforces payment_status while staying backward-compatible", () => {
  const now = new Date();
  const expected = {
    expectedAmount: 50007,
    merchantName: "SEITON STORE",
    createdAt: new Date(now.getTime() - 60_000).toISOString()
  };

  const success = evaluateQrisReceipt(expected, {
    amount: 50007,
    merchant_name: "SEITON STORE",
    transaction_datetime: now.toISOString(),
    payment_status: "SUCCESS",
    payer_app: "GoPay",
    confidence: 0.92
  });
  assert.equal(success.status, "MATCHED");
  assert.equal(success.paymentStatus, "SUCCESS");
  assert.equal(success.payerApp, "GoPay");

  const failed = evaluateQrisReceipt(expected, {
    amount: 50007,
    merchant_name: "SEITON STORE",
    transaction_datetime: now.toISOString(),
    payment_status: "FAILED",
    confidence: 0.95
  });
  assert.equal(failed.status, "MISMATCH");
  assert.ok(failed.reasons.includes("PAYMENT_STATUS_FAILED"));

  const pending = evaluateQrisReceipt(expected, {
    amount: 50007,
    merchant_name: "SEITON STORE",
    transaction_datetime: now.toISOString(),
    payment_status: "PENDING",
    confidence: 0.95
  });
  assert.equal(pending.status, "REVIEW");
  assert.ok(pending.reasons.includes("PAYMENT_STATUS_PENDING"));
});

test("parsePaymentAlertEmail parses trusted bank/merchant emails and blocks spam/rekap/outgoing", async () => {
  assert.equal(isTrustedBankEmailSender("Bank Jago <no-reply@jago.com>"), true);
  assert.equal(isTrustedBankEmailSender("Attacker <fake@evil.example>"), false);

  const jago = parsePaymentAlertEmail({
    from: "Bank Jago <noreply@jago.com>",
    subject: "Uang Masuk ke Kantong Utama",
    text: "Kamu menerima pembayaran QRIS sebesar Rp 35.019. No. Ref: RRN882910291.",
    message_id: "<msg-jago-001@jago.com>"
  });
  assert.equal(jago.accepted, true);
  assert.equal(jago.amount, 35019);
  assert.equal(jago.sourceApp, "email:bank_jago");
  assert.equal(jago.reference, "RRN882910291");

  const k1 = await buildEmailMutationDedupeKey(jago);
  const k2 = await buildEmailMutationDedupeKey(jago);
  assert.equal(k1, k2);
  assert.match(k1, /^[0-9a-f]{64}$/);

  const untrusted = parsePaymentAlertEmail({
    from: "Spoofer <info@phishing.test>",
    subject: "Pembayaran masuk",
    text: "Kamu menerima pembayaran sebesar Rp 35.019"
  });
  assert.equal(untrusted.accepted, false);
  assert.equal(untrusted.reason, "UNTRUSTED_EMAIL_SENDER");

  const dailySummary = parsePaymentAlertEmail({
    from: "GoBiz <no-reply@gobiz.co.id>",
    subject: "Laporan Transaksi Harian Merchant",
    text: "Ringkasan transaksi QRIS hari ini: total pembayaran masuk Rp 1.250.000"
  });
  assert.equal(dailySummary.accepted, false);
  assert.equal(dailySummary.reason, "NON_INCOMING_EMAIL");

  const outgoing = parsePaymentAlertEmail({
    from: "BCA <noreply@bca.co.id>",
    subject: "Transfer Keluar Berhasil",
    text: "Transfer keluar sebesar Rp 50.000 telah berhasil."
  });
  assert.equal(outgoing.accepted, false);
  assert.equal(outgoing.reason, "NON_INCOMING_EMAIL");
});

function createD1Adapter(sqliteDb) {
  const runStatement = (sql, params) => {
    const stmt = sqliteDb.prepare(sql);
    const trimmed = sql.trim().toUpperCase();
    if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA")) {
      return { success: true, results: stmt.all(...params), meta: { changes: 0 } };
    }
    const info = stmt.run(...params);
    return {
      success: true,
      results: [],
      meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) }
    };
  };
  const makePrepared = (sql, params = []) => ({
    sql,
    params,
    bind(...next) { return makePrepared(sql, next); },
    async first(col) {
      const row = sqliteDb.prepare(sql).get(...params);
      if (!row) return null;
      return col ? row[col] : row;
    },
    async all() {
      return { success: true, results: sqliteDb.prepare(sql).all(...params), meta: { changes: 0 } };
    },
    async run() { return runStatement(sql, params); }
  });
  return {
    prepare(sql) { return makePrepared(sql, []); },
    async batch(statements) {
      sqliteDb.exec("BEGIN");
      try {
        const results = statements.map((st) => runStatement(st.sql, st.params));
        sqliteDb.exec("COMMIT");
        return results;
      } catch (error) {
        sqliteDb.exec("ROLLBACK");
        throw error;
      }
    }
  };
}

test("E2E Migration 0017 recycles expired unique codes, blocks duplicate receipt SHA-256, and auto-reconciles unmatched email mutations", async () => {
  const txPath = new URL("../transaction-layer.js", import.meta.url);
  const digitalUrl = pathToFileURL(new URL("../digital-products.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")).href;
  const txSource = fs.readFileSync(txPath, "utf8")
    .replace('import { DurableObject } from "cloudflare:workers";', "class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }")
    .replace('from "./digital-products.mjs";', `from ${JSON.stringify(digitalUrl)};`);
  const { OrderCoordinator } = await import("data:text/javascript;base64," + Buffer.from(txSource, "utf8").toString("base64"));

  const sqlite = new DatabaseSync(":memory:");
  for (const rel of [
    "../migrations/0001_transaction_core.sql",
    "../migrations/0002_multi_item_cart.sql",
    "../migrations/0009_admin_activity_audit.sql",
    "../migrations/0010_digital_products.sql",
    "../migrations/0011_qris_payments.sql",
    "../migrations/0012_qris_static_fallback_product_form.sql",
    "../migrations/0013_payment_methods_and_bank_accounts.sql",
    "../migrations/0015_payment_mutations_and_webhooks.sql",
    "../migrations/0017_qris_engine_optimization.sql"
  ]) {
    sqlite.exec(fs.readFileSync(new URL(rel, import.meta.url), "utf8"));
  }
  sqlite.exec("INSERT INTO app_meta(key, value) VALUES ('transaction_store_state', 'READY')");

  const db = createD1Adapter(sqlite);
  const sampleQris = makeQrisTemplate("0014ID.CO.GOPAY.WWW0118936009140000012345");
  const nowMs = Date.now();
  const pastIso = new Date(nowMs - 40 * 60_000).toISOString();
  const expiredIso = new Date(nowMs - 10 * 60_000).toISOString();
  const activeNowIso = new Date(nowMs).toISOString();
  const futureIso = new Date(nowMs + 30 * 60_000).toISOString();

  // 1. Insert an expired QRIS order with expected_amount = 20007
  sqlite.prepare(
    `INSERT INTO orders(order_id, idempotency_key, channel, customer_id, customer_name, sku, product_name, quantity, unit_price, subtotal, shipping, total, payment_method, status, payment_confirmation_status, created_at, created_ms, updated_at)
     VALUES ('ORD-OLD-1', 'idem-old-1', 'TELEGRAM', '100', 'OldUser', 'SKU-1', 'Produk A', 1, 20000, 20000, 0, 20000, 'QRIS', 'MENUNGGU_PEMBAYARAN', '', ?, ?, ?)`
  ).run(pastIso, nowMs - 40 * 60_000, pastIso);
  sqlite.prepare(
    `INSERT INTO qris_payments(order_id, provider, provider_order_id, amount, base_amount, unique_code, expected_amount, qris_payload, qris_mode, status, expires_at, receipt_sha256, created_at, updated_at)
     VALUES ('ORD-OLD-1', 'internal_qris', 'QR-OLD-1', 20007, 20000, 7, 20007, ?, 'STATIC_FALLBACK', 'PENDING', ?, 'sha256_unique_img_1', ?, ?)`
  ).run(sampleQris, expiredIso, pastIso, pastIso);

  // Expire stale QRIS -> frees expected_amount = 20007!
  const expRes = await expireStaleQrisPaymentsD1(db, activeNowIso);
  assert.equal(expRes.expired, 1);

  // 2. Reuse the EXACT SAME expected_amount = 20007 on a new active order (would fail without Migration 0017!)
  sqlite.prepare(
    `INSERT INTO orders(order_id, idempotency_key, channel, customer_id, customer_name, sku, product_name, quantity, unit_price, subtotal, shipping, total, payment_method, status, payment_confirmation_status, created_at, created_ms, updated_at)
     VALUES ('ORD-NEW-2', 'idem-new-2', 'TELEGRAM', '200', 'NewUser', 'SKU-1', 'Produk A', 1, 20000, 20000, 0, 20000, 'QRIS', 'MENUNGGU_PEMBAYARAN', '', ?, ?, ?)`
  ).run(activeNowIso, nowMs, activeNowIso);
  sqlite.prepare(
    `INSERT INTO qris_payments(order_id, provider, provider_order_id, amount, base_amount, unique_code, expected_amount, qris_payload, qris_mode, status, expires_at, created_at, updated_at)
     VALUES ('ORD-NEW-2', 'internal_qris', 'QR-NEW-2', 20007, 20000, 7, 20007, ?, 'STATIC_FALLBACK', 'PENDING', ?, ?, ?)`
  ).run(sampleQris, futureIso, activeNowIso, activeNowIso);

  // 3. Verify receipt_sha256 unique index blocks reusing the same screenshot bytes on another order
  assert.throws(() => {
    sqlite.prepare("UPDATE qris_payments SET receipt_sha256 = 'sha256_unique_img_1' WHERE order_id = 'ORD-NEW-2'").run();
  }, /UNIQUE constraint failed/);

  // 4. Insert an UNMATCHED cloud email mutation arriving inside the valid order window
  sqlite.prepare(
    `INSERT INTO payment_mutations(mutation_id, device_id, source_app, title, body, extracted_amount, dedupe_key, match_status, received_at)
     VALUES ('mut_email_1', 'cloud-email-router', 'email:bank_jago', 'Uang Masuk', 'Pembayaran QRIS Rp 20.007', 20007, 'dedupe_email_1', 'UNMATCHED', ?)`
  ).run(activeNowIso);

  const env = { DB: db };
  const coordinator = new OrderCoordinator({ blockConcurrencyWhile: (fn) => fn(), storage: { sql: { exec() {} } } }, env);
  let onApprovedCount = 0;
  const hooks = {
    approveByMutation: (_env, orderId, info, actor) => coordinator.approvePaymentByMutation(orderId, info, actor),
    onApproved: async () => { onApprovedCount++; }
  };

  // 5. Run active auto-reconciler (cron / qris:check)
  const summary = await reconcilePendingQrisPayments(env, hooks, 25);
  assert.equal(summary.checked, 1);
  assert.equal(summary.matched, 1);
  assert.equal(onApprovedCount, 1);

  // 6. Re-checking the same order is idempotent (ALREADY_PAID, no second receipt!)
  const secondCheck = await reconcileSingleQrisOrder(env, "ORD-NEW-2", hooks);
  assert.equal(secondCheck.status, "ALREADY_PAID");
  assert.equal(onApprovedCount, 1);

  const orderRow = sqlite.prepare("SELECT status, payment_confirmation_status, receipt_code FROM orders WHERE order_id='ORD-NEW-2'").get();
  assert.equal(orderRow.status, "DIBAYAR");
  assert.equal(orderRow.payment_confirmation_status, "DISETUJUI");
  assert.ok(orderRow.receipt_code);

  const mutRow = sqlite.prepare("SELECT match_status, matched_order_id FROM payment_mutations WHERE mutation_id='mut_email_1'").get();
  assert.equal(mutRow.match_status, "MATCHED");
  assert.equal(mutRow.matched_order_id, "ORD-NEW-2");
});

test("PaddleOCR client validates HTTPS/SSRF, parses custom OCR payload, and falls back safely on errors", async () => {
  assert.equal(isPaddleOcrConfigured({ PADDLE_OCR_URL: "https://ocr.seiton.biz.id/ocr/qris-receipt", PADDLE_OCR_SECRET: "sec_123" }), true);
  assert.equal(isPaddleOcrConfigured({ PADDLE_OCR_URL: "http://127.0.0.1:8080/ocr", PADDLE_OCR_SECRET: "sec_123" }), false);
  assert.equal(isPaddleOcrConfigured({ PADDLE_OCR_URL: "https://ocr.seiton.biz.id/ocr", PADDLE_OCR_SECRET: "" }), false);

  assert.equal(getOcrAutoApproveMaxAmount({ QRIS_OCR_AUTO_APPROVE_MAX_AMOUNT: "150000" }), 150000);
  assert.equal(getOcrAutoApproveMaxAmount({ QRIS_OCR_AUTO_APPROVE_MAX_AMOUNT: "" }), null);
  assert.equal(getOcrAutoApproveMaxAmount({ QRIS_OCR_AUTO_APPROVE_MAX_AMOUNT: "-5" }), null);

  let sentSecret = "";
  const okRes = await runPaddleReceiptOcr(
    { PADDLE_OCR_URL: "https://ocr.seiton.biz.id/ocr/qris-receipt", PADDLE_OCR_SECRET: "sec_test_123" },
    { imageBase64: "AAAA", mimeType: "image/png", expectedAmount: 50007, merchantName: "SEITON", orderId: "ORD-1" },
    async (_url, init) => {
      sentSecret = init.headers["X-OCR-Secret"];
      return new Response(JSON.stringify({
        ok: true,
        model_version: "ppocrv4-id-qris-v1",
        quality_warnings: [],
        extraction: {
          amount: 50007,
          merchant_name: "SEITON STORE",
          transaction_datetime: "2026-12-02T21:45:10+07:00",
          transaction_reference: "RRN202612029981",
          payment_status: "SUCCESS",
          payer_app: "GoPay",
          confidence: 0.98
        }
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
  );
  assert.equal(sentSecret, "sec_test_123");
  assert.equal(okRes.status, "EXTRACTED");
  assert.equal(okRes.engine, "paddleocr");
  assert.equal(okRes.extraction.amount, 50007);
  assert.equal(okRes.extraction.payment_status, "SUCCESS");

  const failRes = await runPaddleReceiptOcr(
    { PADDLE_OCR_URL: "https://ocr.seiton.biz.id/ocr/qris-receipt", PADDLE_OCR_SECRET: "sec_test_123" },
    { imageBase64: "AAAA", mimeType: "image/png" },
    async () => new Response("error", { status: 503 })
  );
  assert.equal(failRes.status, "FALLBACK");
  assert.equal(failRes.reason, "PADDLE_OCR_HTTP_503");
});

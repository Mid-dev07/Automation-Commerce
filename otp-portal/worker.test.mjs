import test from "node:test";
import assert from "node:assert/strict";
import worker, { normalizeAddress, sha256, sanitizeText, extractOtpCodes } from "./index.js";
import { parseEmail } from "./email-parser.js";

test("mailbox address normalization enforces allowed domains", () => {
  assert.equal(normalizeAddress("Test.QA99@Seiton.biz.id"), "test.qa99@seiton.biz.id");
  assert.throws(() => normalizeAddress("not-an-email"), /tidak valid/i);
  assert.throws(() => normalizeAddress("user@unauthorized.example"), /belum terverifikasi/i);
});

test("sha256 produces stable lowercase hex digest", async () => {
  const hash = await sha256("test@seiton.biz.id");
  assert.equal(hash.length, 64);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(await sha256("test@seiton.biz.id"), hash);
});

test("sanitizeText strips control chars and normalizes whitespace", () => {
  assert.equal(sanitizeText("Kode:\u0000  849201\r\n  OK"), "Kode: 849201\n OK");
});

test("extractOtpCodes returns unique 4-8 digit candidates", () => {
  assert.deepEqual(extractOtpCodes("Gunakan kode 849201 atau ulangi 849201 (pin 4321)."), ["849201", "4321"]);
  assert.deepEqual(extractOtpCodes("Tidak ada kode numerik."), []);
});

test("plain text MIME message is parsed by deployed email-parser", () => {
  const message = parseEmail("From: no-reply@example.com\r\nSubject: Kode Verifikasi\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nKode Anda 849201");
  assert.equal(message.subject, "Kode Verifikasi");
  assert.equal(message.from, "no-reply@example.com");
  assert.match(message.text, /849201/);
});

test("deployed OTP portal entrypoint responds ready on GET /health", async () => {
  const res = await worker.fetch(new Request("https://otp.seiton.biz.id/health"), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "seiton-otp-portal");
  assert.equal(body.status, "ready");
});

test("OTP readiness is private and checks configuration without touching storage or asserting delivery", async () => {
  const url = "https://otp.seiton.biz.id/internal/readiness";
  const unused = () => assert.fail("Storage must not be contacted");
  const env = {
    OTP_INTERNAL_SECRET: "local-only-synthetic-fixture",
    OTP_EMAIL_ENCRYPTION_KEY: Buffer.alloc(32, 42).toString("base64"),
    MAILBOX_INDEX: { get: unused, idFromName: unused },
    MUSE_KV: { get: unused, put: unused, list: unused },
    OTP_KV: { get: unused, put: unused, delete: unused }
  };
  const req = () => new Request(url, { headers: { Authorization: "Bearer " + env.OTP_INTERNAL_SECRET } });
  assert.equal((await worker.fetch(new Request(url), env)).status, 401);
  assert.equal((await worker.fetch(req(), { ...env, OTP_INTERNAL_SECRET: "" })).status, 401);
  const config = {
    ok: true, service: "seiton-otp-portal", configuration_ready: true, inbound_email_routing: "unverified"
  };
  const response = await worker.fetch(req(), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.deepEqual(await response.json(), config);
  for (const bad of [
    { MAILBOX_INDEX: undefined }, { OTP_KV: {} }, { MUSE_KV: {} },
    { OTP_ALLOWED_DOMAINS: " , " }, { OTP_EMAIL_ENCRYPTION_KEY: "bad" }, { OTP_EMAIL_ENCRYPTION_KEY: "" }
  ]) {
    const failed = await worker.fetch(req(), { ...env, ...bad });
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { ...config, ok: false, configuration_ready: false });
  }
});

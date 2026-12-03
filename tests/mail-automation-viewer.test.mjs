import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";

import mailWorker, { encryptMessagePayload } from "../mail-automation/worker.js";
import { renderBuyerViewerPage } from "../mail-automation/viewer-page.mjs";

function createMailTestEnv() {
  const sqlite = new DatabaseSync(":memory:");
  const migrationsDir = new URL("../mail-automation/migrations/", import.meta.url);
  for (const file of [
    "0001_initial.sql",
    "0002_owner_2fa_machine_tokens.sql",
    "0003_public_tmail_inboxes.sql"
  ]) {
    sqlite.exec(readFileSync(new URL(file, migrationsDir), "utf8"));
  }

  sqlite.exec(
    "INSERT INTO mail_admin(id,password_salt,password_hash,created_at) VALUES('owner','salt','hash',1700000000000)"
  );

  const db = {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      const wrap = (params) => ({
        async first() {
          return stmt.get(...params) ?? null;
        },
        async all() {
          return { results: stmt.all(...params) };
        },
        async run() {
          const info = stmt.run(...params);
          return { success: true, meta: { changes: Number(info.changes || 0) } };
        }
      });
      return {
        bind(...params) {
          return wrap(params);
        },
        async first() {
          return stmt.get() ?? null;
        },
        async all() {
          return { results: stmt.all() };
        },
        async run() {
          const info = stmt.run();
          return { success: true, meta: { changes: Number(info.changes || 0) } };
        }
      };
    },
    async batch(statements) {
      const out = [];
      for (const s of statements) out.push(await s.run());
      return out;
    }
  };

  const machineToken = "m".repeat(48);
  const encKey = Buffer.alloc(32, 0x42).toString("base64");
  return {
    sqlite,
    machineToken,
    env: {
      MAIL_DB: db,
      MAIL_VM_API_TOKEN: machineToken,
      MAIL_MESSAGE_ENCRYPTION_KEY: encKey
    }
  };
}

test("Machine API issues signed viewer_url and Buyer OTP Viewer reads OTP without API token", async () => {
  const { sqlite, machineToken, env } = createMailTestEnv();

  // 1. Create mailbox via Machine API (ttlSeconds=0 unlimited)
  const createRes = await mailWorker.fetch(
    new Request("https://mail.seiton.biz.id/api/v1/machine/mailboxes", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + machineToken,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ label: "Muse 1B", ttlSeconds: 0, clientRef: "muse-test-1" })
    }),
    env
  );
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.ok, true);
  assert.match(created.mailbox.viewer_url, /^https:\/\/mail\.seiton\.biz\.id\/view\/[0-9a-f-]{36}\.[0-9a-f]{32}$/);
  assert.equal(created.mailbox.inbox_url, created.mailbox.viewer_url);

  const aliasId = created.mailbox.id;
  const viewerUrl = new URL(created.mailbox.viewer_url);
  const viewerToken = viewerUrl.pathname.slice("/view/".length);

  // 2. Seed an encrypted OTP message into mail_messages
  const enc = await encryptMessagePayload(env, aliasId, {
    sender: "noreply@muse.ai",
    recipient: created.mailbox.email,
    subject: "Kode Verifikasi Muse",
    body_text: "Kode verifikasi kamu adalah 847291. Jangan bagikan ke siapa pun.",
    verification_code: "847291"
  });
  sqlite.prepare(
    "INSERT INTO mail_messages(id,alias_id,sender,recipient,subject,body_text,verification_code,message_id,received_at,payload_iv,payload_ciphertext) " +
    "VALUES(?,?, '', ?, '', '', NULL, 'msg-1', ?, ?, ?)"
  ).run("33333333-3333-4333-8333-333333333333", aliasId, created.mailbox.email, Date.now(), enc.iv, enc.ciphertext);

  // 3. Opening /view/<token> in browser renders valid Swiss Operations HTML with working inline JS
  const pageRes = await mailWorker.fetch(
    new Request(created.mailbox.viewer_url, {
      method: "GET",
      headers: { Accept: "text/html,application/xhtml+xml" }
    }),
    env
  );
  assert.equal(pageRes.status, 200);
  const pageHtml = await pageRes.text();
  assert.match(pageHtml, /SeitonMail — Inbox OTP/);
  assert.match(pageHtml, /#F7F5EF/);
  assert.match(pageHtml, /#1F2937/);
  assert.match(pageHtml, /#B94A22/);
  assert.match(pageHtml, /prefers-reduced-motion/);
  assert.match(pageHtml, /:focus-visible/);
  assert.doesNotMatch(pageHtml, /fonts\.googleapis\.com|cdnjs\.cloudflare\.com/);
  const scriptMatch = pageHtml.match(/<script nonce="[a-f0-9]+">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "Viewer inline script must exist");
  assert.doesNotThrow(() => new vm.Script(scriptMatch[1], { filename: "viewer-inline.js" }));

  // 4. POST /api/public/viewer with signed token returns decrypted OTP & body without Bearer token
  const viewerApiRes = await mailWorker.fetch(
    new Request("https://mail.seiton.biz.id/api/public/viewer", {
      method: "POST",
      headers: {
        Origin: "https://mail.seiton.biz.id",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ token: viewerToken })
    }),
    env
  );
  assert.equal(viewerApiRes.status, 200);
  const viewerData = await viewerApiRes.json();
  assert.equal(viewerData.ok, true);
  assert.equal(viewerData.mailbox.email, created.mailbox.email);
  assert.equal(viewerData.messages.length, 1);
  assert.equal(viewerData.messages[0].verification_code, "847291");
  assert.match(viewerData.messages[0].body_text, /847291/);

  // 5. Tampered HMAC and cross-origin requests are rejected
  const tamperedToken = viewerToken.slice(0, -1) + (viewerToken.endsWith("0") ? "1" : "0");
  const tamperRes = await mailWorker.fetch(
    new Request("https://mail.seiton.biz.id/api/public/viewer", {
      method: "POST",
      headers: { Origin: "https://mail.seiton.biz.id", "Content-Type": "application/json" },
      body: JSON.stringify({ token: tamperedToken })
    }),
    env
  );
  assert.equal(tamperRes.status, 404);

  const corsRes = await mailWorker.fetch(
    new Request("https://mail.seiton.biz.id/api/public/viewer", {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ token: viewerToken })
    }),
    env
  );
  assert.equal(corsRes.status, 403);

  // 6. Legacy browser links (/api/v1/machine/messages?mailboxId=... and /mailboxes/<id>) redirect 302 -> /view/<token>
  for (const legacyPath of [
    `/api/v1/machine/messages?mailboxId=${aliasId}`,
    `/api/v1/machine/messages?aliasId=${aliasId}&after=0`,
    `/api/v1/machine/mailboxes/${aliasId}`,
    `/api/v1/machine/mailboxes/${aliasId}/messages`,
    `/api/v1/machine/aliases/${aliasId}/messages`
  ]) {
    const redirRes = await mailWorker.fetch(
      new Request("https://mail.seiton.biz.id" + legacyPath, {
        method: "GET",
        headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" }
      }),
      env
    );
    assert.equal(redirRes.status, 302, "Expected 302 redirect for legacy browser path: " + legacyPath);
    assert.equal(redirRes.headers.get("Location"), "/view/" + viewerToken);
  }

  // 7. Non-browser API calls and list endpoints STILL fail closed with 401 "Token API tidak valid."
  for (const req of [
    new Request(`https://mail.seiton.biz.id/api/v1/machine/messages?mailboxId=${aliasId}`, {
      method: "GET",
      headers: { Accept: "application/json" }
    }),
    new Request(`https://mail.seiton.biz.id/api/v1/machine/messages?mailboxId=${aliasId}`, {
      method: "GET"
    }),
    new Request("https://mail.seiton.biz.id/api/v1/machine/mailboxes", {
      method: "GET",
      headers: { Accept: "text/html" }
    })
  ]) {
    const apiDeny = await mailWorker.fetch(req, env);
    assert.equal(apiDeny.status, 401);
    const denyJson = await apiDeny.json();
    assert.equal(denyJson.error, "Token API tidak valid.");
  }

  // 8. Revoking the mailbox immediately disables viewer access (410 Gone)
  const revokeRes = await mailWorker.fetch(
    new Request(`https://mail.seiton.biz.id/api/v1/machine/mailboxes/${aliasId}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer " + machineToken }
    }),
    env
  );
  assert.equal(revokeRes.status, 200);

  const afterRevokeApi = await mailWorker.fetch(
    new Request("https://mail.seiton.biz.id/api/public/viewer", {
      method: "POST",
      headers: { Origin: "https://mail.seiton.biz.id", "Content-Type": "application/json" },
      body: JSON.stringify({ token: viewerToken })
    }),
    env
  );
  assert.equal(afterRevokeApi.status, 410);

  const afterRevokeLegacy = await mailWorker.fetch(
    new Request(`https://mail.seiton.biz.id/api/v1/machine/messages?mailboxId=${aliasId}`, {
      method: "GET",
      headers: { Accept: "text/html" }
    }),
    env
  );
  assert.equal(afterRevokeLegacy.status, 410);
  assert.match(await afterRevokeLegacy.text(), /tidak aktif atau kedaluwarsa/i);
});

test("renderBuyerViewerPage sets strict nonce CSP and zero external assets", async () => {
  const res = renderBuyerViewerPage("deadbeef01");
  const csp = res.headers.get("Content-Security-Policy") || "";
  assert.equal(res.status, 200);
  assert.match(csp, /style-src 'nonce-deadbeef01'/);
  assert.match(csp, /script-src 'nonce-deadbeef01'/);
  assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(res.headers.get("X-Frame-Options"), "DENY");
});

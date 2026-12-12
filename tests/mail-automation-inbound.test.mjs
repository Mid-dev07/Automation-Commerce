import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../mail-automation/worker.js";
import { handleInboundEmail, scheduledCleanup } from "../mail-automation/inbound.mjs";
import { sha256Hex, UNLIMITED_EXPIRES_AT_MS } from "../mail-automation/core.mjs";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const ORIGIN = "https://mail.seiton.biz.id";

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  const dir = new URL("../mail-automation/migrations/", import.meta.url);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    sql.exec(readFileSync(new URL(file, dir), "utf8"));
  }

  // Exercise the actual queries, including D1 batch ordering and rollback.
  const db = {
    prepare(query) {
      const stmt = sql.prepare(query);
      const bind = (...args) => ({
        first: () => stmt.get(...args) ?? null,
        run: () => ({ meta: stmt.run(...args) })
      });
      return { bind, ...bind() };
    },
    batch(statements) {
      sql.exec("BEGIN");
      try {
        const result = statements.map((s) => s.run());
        sql.exec("COMMIT");
        return result;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    }
  };
  const env = {
    MAIL_DB: db,
    MAIL_MESSAGE_ENCRYPTION_KEY: Buffer.alloc(32, 42).toString("base64"),
    MAIL_VM_API_TOKEN: "m".repeat(48)
  };
  function create(slug, expiresAt = NOW + 365 * DAY, count = 0) {
    const id = crypto.randomUUID();
    sql.prepare("INSERT INTO mail_aliases(id,slug,created_at,expires_at,received_count) VALUES(?,?,?,?,?)")
      .run(id, slug, NOW - DAY, expiresAt, count);
    return id;
  }
  function message(slug, key) {
    return {
      to: slug + "@seiton.my.id", from: "sender@example.test",
      headers: new Headers({ "message-id": "<" + key + "@example.test>" }),
      raw: "Subject: Synthetic fixture\r\n\r\nLocal test",
      setReject(reason) { this.rejected = reason; }
    };
  }
  async function deliver(slug, key) {
    const msg = message(slug, key);
    await worker.email(msg, env);
    return msg.rejected;
  }
  const alias = (id) => sql.prepare("SELECT * FROM mail_aliases WHERE id=?").get(id);
  const stored = (id) => sql.prepare("SELECT COUNT(*) AS n FROM mail_messages WHERE alias_id=?").get(id).n;
  return { sql, env, create, message, deliver, alias, stored };
}

test("redelivery charges only one slot per mailbox and preserves the last unique receipt", async (t) => {
  const { create, deliver, alias, stored } = fixture(t);
  const a = create("alpha");
  const b = create("bravo");
  assert.deepEqual(await Promise.all([deliver("alpha", "one"), deliver("alpha", "one")]), [undefined, undefined]);
  t.mock.timers.tick(1000);
  assert.equal(await deliver("alpha", "one"), undefined);
  assert.equal(await deliver("bravo", "one"), undefined);
  assert.equal(alias(a).last_received_at, NOW);
  assert.equal(alias(b).last_received_at, NOW + 1000);
  for (const id of [a, b]) {
    assert.equal(stored(id), 1);
    assert.equal(alias(id).received_count, 1);
  }
});

test("the last slot admits one unique message, acknowledges its retry and never refunds deletions", async (t) => {
  const { sql, create, deliver, alias, stored } = fixture(t);
  const id = create("limit", NOW + DAY, 99);
  const result = await Promise.all([deliver("limit", "first"), deliver("limit", "second")]);
  assert.equal(result.filter(Boolean).length, 1);
  assert.equal(await deliver("limit", result[0] ? "second" : "first"), undefined);
  assert.equal(stored(id), 1);
  sql.exec("DELETE FROM mail_messages");
  assert.ok(await deliver("limit", "another"));
  assert.equal(alias(id).received_count, 100);
  assert.equal(stored(id), 0);
});

test("neither an insert nor an accounting failure leaves a partial write", async (t) => {
  const { sql, env, create, message, alias, stored } = fixture(t);
  const id = create("atomic");
  for (const operation of ["INSERT ON mail_messages", "UPDATE ON mail_aliases"]) {
    sql.exec("CREATE TRIGGER fail BEFORE " + operation + " BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
    await assert.rejects(handleInboundEmail(message("atomic", "one"), env), /test failure/);
    sql.exec("DROP TRIGGER fail");
    assert.equal(alias(id).received_count, 0);
    assert.equal(alias(id).last_received_at, null);
    assert.equal(stored(id), 0);
  }
});

test("a revocation while ingesting cannot leave a new message behind", async (t) => {
  const { sql, env, create, deliver, alias, stored } = fixture(t);
  const id = create("race");
  const batch = env.MAIL_DB.batch;
  env.MAIL_DB.batch = (statements) => {
    sql.prepare("UPDATE mail_aliases SET status='REVOKED' WHERE id=?").run(id);
    return batch(statements);
  };
  assert.ok(await deliver("race", "late"));
  assert.equal(stored(id), 0);
  assert.equal(alias(id).received_count, 0);
});

test("owner, machine and legacy revocations start one grace period, never extending a prior expiry", async (t) => {
  const { sql, env, create, deliver, alias, stored } = fixture(t);
  const owner = create("owner-test");
  const machine = create("machine-test", UNLIMITED_EXPIRES_AT_MS);
  const legacy = create("legacy");
  const expired = create("expired", NOW - DAY);
  const live = create("active");
  assert.equal(await deliver("legacy", "old"), undefined);
  sql.prepare("UPDATE mail_aliases SET status='REVOKED' WHERE id=?").run(legacy);
  sql.prepare("INSERT INTO mail_public_mailboxes VALUES(?,?,?,?)").run(legacy, "salt", "hash", NOW);
  const token = "a".repeat(64);
  sql.prepare("INSERT INTO mail_sessions VALUES(?,?,?,?)").run(await sha256Hex(token), NOW, NOW + 3 * DAY, NOW);
  sql.prepare("INSERT INTO mail_machine_aliases VALUES(?,?,?,?)")
    .run(machine, "test", await sha256Hex(env.MAIL_VM_API_TOKEN), NOW);

  async function revoke(id) {
    const path = id === machine ? "/api/v1/machine/mailboxes/" : "/api/mailboxes/";
    const headers = id === machine ? { Authorization: "Bearer " + env.MAIL_VM_API_TOKEN }
      : { Origin: ORIGIN, Cookie: "__Host-mail_session=" + token };
    const response = await worker.fetch(new Request(ORIGIN + path + id, { method: "DELETE", headers }), env);
    assert.equal(response.status, 200);
  }
  for (const id of [owner, machine, expired]) await revoke(id);
  assert.equal(alias(expired).expires_at, NOW - DAY);
  for (const id of [owner, machine]) {
    assert.equal(alias(id).status, "REVOKED");
    assert.equal(alias(id).expires_at, NOW);
  }
  await worker.scheduled({}, env);
  assert.equal(stored(legacy), 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM mail_public_mailboxes").get().n, 0);
  assert.equal(alias(legacy).expires_at, NOW);
  t.mock.timers.tick(DAY);
  for (const id of [owner, machine]) await revoke(id);
  t.mock.timers.tick(6 * DAY - 1);
  await scheduledCleanup(env);
  assert.equal(alias(expired), undefined);
  for (const id of [owner, machine, legacy]) assert.equal(alias(id).expires_at, NOW);
  t.mock.timers.tick(1);
  await scheduledCleanup(env);
  for (const id of [owner, machine, legacy]) assert.equal(alias(id), undefined);
  assert.equal(alias(live).expires_at, NOW + 365 * DAY);
});

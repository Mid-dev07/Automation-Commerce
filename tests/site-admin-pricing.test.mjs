import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { page } from "../site-admin/owner-page.mjs";
import { getPricing, price, savePricing } from "../site-admin/pricing.mjs";

test("pricing accepts intentional zero and valid integer rupiah only", () => {
  for (const value of [0, 1, 259000, 1_000_000_000]) assert.equal(price(value), value);
  for (const value of [undefined, null, "", " ", "0", "123", true, false, [], {}, NaN, Infinity, -1, 1.2, 1_000_000_001]) {
    assert.throws(() => price(value), /Harga/);
  }
});

test("invalid service and add-on prices abort before reading or replacing the catalog", async () => {
  const env = { get SITE_DB() { assert.fail("invalid input must not touch the database"); } };
  for (const key of ["produk", "tambahan"]) {
    for (const harga of [null, "", "   ", false, []]) {
      const body = { produk: [], tambahan: [] };
      body[key].push({ id: "sample", nama: "Contoh", harga });
      await assert.rejects(savePricing(env, body, "fixture"), /Harga/);
    }
  }
});

test("legacy invalid prices remain unknown on read instead of becoming free", async () => {
  const results = [null, "", " ", false, -1, 0, 259000].map((price, i) => ({ id: "test-" + i, price }));
  const SITE_DB = { prepare: () => ({ all: async () => ({ results }), first: async () => null }) };
  const data = await getPricing({ SITE_DB });
  for (const group of [data.produk, data.tambahan]) {
    assert.deepEqual(group.map(row => row.harga), [null, null, null, null, null, 0, 259000]);
  }
});

test("public pricing keeps integer and legacy decimal-text rows numeric without inventing free offers", async () => {
  const { default: worker } = await import("../site-admin/worker.js");
  const rows = [259000, "349000", 0, "0", " ", null, "1e3", "200.5", "1000000001", true]
    .map((price, index) => ({ id: "item-" + index, name: "Contoh", available: 1, price }));
  const SITE_DB = {
    prepare: () => ({
      all: async () => ({ results: rows }),
      first: async () => ({ value: "6", updated_at: "2026-12-01T00:00:00.000Z" }),
    }),
  };
  const origin = "https://seiton.biz.id";
  const response = await worker.fetch(new Request("https://admin.seiton.biz.id/api/pricing", {
    headers: { Origin: origin },
  }), { SITE_DB });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=60, stale-while-revalidate=300");
  const data = await response.json();
  assert.equal(data.version, "6");
  for (const group of [data.produk, data.tambahan]) {
    assert.deepEqual(group.map(item => item.harga), [259000, 349000, 0, 0, null, null, null, null, null, null]);
  }
});

// Run the actual embedded editor script against small, isolated DOM and API doubles.
function editor() {
  const nodes = new Map();
  const saves = [];
  const deletes = [];
  const rows = { "[data-svc]": [], "[data-addon]": [] };
  function byId(id) {
    if (!nodes.has(id)) nodes.set(id, {
      style: {}, classList: { add() {}, remove() {} }, innerHTML: "",
      addEventListener(event, fn) { this[event] = fn; },
      insertAdjacentHTML(position, html) {
        assert.equal(position, "beforeend");
        this.innerHTML += html;
      }
    });
    return nodes.get(id);
  }
  const document = {
    getElementById: byId,
    querySelectorAll: selector => rows[selector] || [],
    addEventListener(event, fn) { if (event === "click") deletes.push(fn); }
  };
  const fetch = async (path, opts) => {
    if (path === "/api/session") return { ok: true, json: async () => ({ authenticated: false }) };
    assert.equal(path, "/api/admin/pricing");
    assert.equal(opts.method, "PUT");
    const body = JSON.parse(opts.body);
    saves.push(body);
    return { ok: true, json: async () => body };
  };
  const script = page().split("<script>")[1].split("</script>")[0];
  vm.runInNewContext(script, { document, window: { addEventListener() {} }, fetch, crypto });
  function addFixture(type, value) {
    const priceInput = {
      type: "number", value,
      get valueAsNumber() { return this.value === "" ? NaN : Number(this.value); },
      focus() { this.focused = true; }
    };
    const fields = {
      "[data-k=harga]": priceInput,
      "[data-k=fitur]": { value: "Menu\r\n  \nKatalog\n" },
      "[data-k=nama]": { value: "Draft" }
    };
    rows[type].push({ querySelector: key => fields[key] });
    return priceInput;
  }
  return { byId, saves, addFixture, click: async target => {
    for (const fn of deletes) await fn({ target });
  } };
}

test("blank prices block the editor's PUT; explicit zero and multiline features round-trip", async () => {
  const { byId, saves, addFixture } = editor();
  const service = addFixture("[data-svc]", "");
  const addon = addFixture("[data-addon]", "");
  await byId("save").click();
  assert.equal(saves.length, 0);
  assert.equal(service.focused, true);
  service.value = "0";
  await byId("save").click();
  assert.equal(saves.length, 0);
  assert.equal(addon.focused, true);
  addon.value = "0";
  await byId("save").click();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].produk[0].harga, 0);
  assert.equal(saves[0].tambahan[0].harga, 0);
  assert.deepEqual(saves[0].produk[0].fitur, ["Menu", "Katalog"]);
  assert.match(byId("services").innerHTML, /Menu\nKatalog/);
});

test("adding and removing either type leaves all other draft cards in place", async () => {
  const { byId, click } = editor();
  byId("services").innerHTML = "draft service";
  byId("addons").innerHTML = "draft add-on";
  byId("addService").click();
  byId("addAddon").click();
  for (const id of ["services", "addons"]) {
    const html = byId(id).innerHTML;
    assert.match(html, /^draft /);
    assert.match(html, /data-k="harga"[^>]+required value=""/);
    assert.doesNotMatch(html, /data-k="tersedia"[^>]*checked/);
  }
  for (const type of ["svc", "addon"]) {
    let removed = false;
    await click({ closest: key => {
      if (key === "[data-del-" + type + "]") return {};
      if (key === "[data-" + type + "]") return { remove() { removed = true; } };
      return null;
    } });
    assert.equal(removed, true);
    assert.match(byId("services").innerHTML, /^draft service/);
    assert.match(byId("addons").innerHTML, /^draft add-on/);
  }
});

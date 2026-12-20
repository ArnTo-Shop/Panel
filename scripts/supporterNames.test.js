#!/usr/bin/env node
/**
 * Checks for supporter names (server/services/supporterService.js fillTags /
 * namesReady + routes/supporters.js): a supporter saved without a tag — the
 * shop's import took tags from its own Discord cache, so anyone it had not seen
 * came in with none; one added from the page while the bus was down too — is
 * looked up with the panel's bot when the page lists, and the list / history
 * carry the name on that same open. One with a tag is never asked; the bus down
 * leaves it for the next listing; an unknown user is not asked again for an
 * hour; a tag typed in meanwhile wins; two listings share one run; a slow
 * Discord does not hold the page past the wait. The bus and ticket menus are
 * stubbed; the shared store is a real SQLite file in a temp folder.
 * Run:  node scripts/supporterNames.test.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");
const express = require("express");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "supporter-names-test-"));
process.env.SHARED_DB_PATH = path.join(TMP, "shared.sqlite");

// ── Stubs ────────────────────────────────────────────────────────────────────
const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, "..", "server", rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

// The panel's bot: `names` = the users Discord knows; `down` = the bus is not up.
const bus = { names: new Map(), down: false, delayMs: 0, asked: [], during: null };
stub("services/discordBus", {
    userTag: async (id) => {
        bus.asked.push(id);
        if (bus.delayMs) await new Promise((r) => setTimeout(r, bus.delayMs));
        if (bus.down) return undefined;
        bus.during?.(id);
        if (!bus.names.has(id)) throw Object.assign(new Error("Unknown User"), { code: 10013 });
        return bus.names.get(id);
    },
    status: () => ({ ready: !bus.down }),
    handlerOf: () => null, // no shop: page changes answer { sent: false }
    canHandle: () => false,
    notify: async () => {},
    request: async () => ({}),
});
stub("services/ticketMenuService", { get: () => ({ sellers: [] }) });
// The page as the owner sees it — everything (the role table: scripts/accessRoles.test.js).
stub("middleware/auth", { hasGrant: () => true, grantAuth: () => (_req, _res, next) => next() });

const sharedStore = require("../server/services/sharedStore");
const supporters = require("../server/services/supporterService");
const { panel } = require("../server/routes/supporters");

// Fake ids, made up for the test.
const A = "100000000000000001"; // imported, Discord knows them
const B = "100000000000000002"; // imported, Discord knows them
const C = "100000000000000003"; // imported with a tag already
const GONE = "100000000000000004"; // imported, the account no longer exists
const SHOP = "shop-project";

const legacy = (userId, userTag = null) => ({ userId, userTag, bank: { shortName: "MBBank", bin: "970422" }, account_number: "0123456789", balance: 0, joinedAt: 1_700_000_000_000, owed: {} });
const tagOf = (id) => sharedStore.raw().prepare("SELECT user_tag FROM supporters WHERE user_id = ?").pluck().get(id);
const setTag = (id, tag) => sharedStore.raw().prepare("UPDATE supporters SET user_tag = ? WHERE user_id = ?").run(tag, id);

// ── Helpers ──────────────────────────────────────────────────────────────────
let server;
const call = (method, p, body) =>
    new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request(
            { port: server.address().port, path: p, method, agent: false, headers: data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {} },
            (res) => {
                let out = "";
                res.on("data", (c) => (out += c));
                res.on("end", () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : null }));
            },
        );
        req.on("error", reject);
        req.end(data);
    });

let failures = 0;
const test = async (name, fn) => {
    try {
        await fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures++;
        console.log(`  ✗ ${name}\n    ${err.stack}`);
    }
};

(async () => {
    const app = express();
    app.use(express.json());
    app.use(panel);
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));

    supporters.start();
    const imported = supporters.importFrom(SHOP, { supporters: [legacy(A), legacy(B), legacy(C, "carol"), legacy(GONE)] });
    assert.strictEqual(imported.supporters, 4);
    bus.names.set(A, "alice").set(B, "bob").set(C, "carol-new");

    console.log("filling in missing names");

    await test("the import kept no tag for users the shop had not cached", () => {
        const byId = new Map(supporters.list().map((s) => [s.userId, s.userTag]));
        assert.strictEqual(byId.get(A), null);
        assert.strictEqual(byId.get(B), null);
        assert.strictEqual(byId.get(C), "carol");
    });

    await test("the bus down: nothing filled, nothing remembered, the page still lists", async () => {
        bus.down = true;
        const r = await call("GET", "/");
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.supporters.find((s) => s.userId === A).userTag, null);
        assert.strictEqual(bus.asked.length, 1, "stops at the first answer of a bus that is down");
        bus.down = false;
        bus.asked = [];
    });

    await test("the page's list shows the names on the same open, saved for next time", async () => {
        const r = await call("GET", "/");
        assert.strictEqual(r.status, 200);
        const byId = new Map(r.body.supporters.map((s) => [s.userId, s.userTag]));
        assert.strictEqual(byId.get(A), "alice");
        assert.strictEqual(byId.get(B), "bob");
        assert.strictEqual(byId.get(GONE), null, "an account that is gone stays without a name");
        assert.strictEqual(tagOf(A), "alice");
        assert.strictEqual(tagOf(B), "bob");
    });

    await test("a supporter who already has a tag is never asked (and keeps it)", () => {
        assert.ok(!bus.asked.includes(C));
        assert.strictEqual(tagOf(C), "carol");
    });

    await test("the history shows the filled names too", async () => {
        const r = await call("GET", `/ledger?userId=${A}`);
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.entries.length);
        assert.ok(r.body.entries.every((e) => e.userTag === "alice"));
    });

    await test("an unknown user is not asked again within the hour; named ones never again", async () => {
        bus.asked = [];
        await call("GET", "/");
        await call("GET", "/ledger");
        assert.deepStrictEqual(bus.asked, []);
    });

    console.log("\nedges");

    await test("a name typed in while the lookup runs wins", async () => {
        setTag(A, null);
        bus.during = (id) => id === A && supporters.update(A, { userTag: "typed-by-hand" });
        assert.strictEqual(await supporters.fillTags(), 0);
        bus.during = null;
        assert.strictEqual(tagOf(A), "typed-by-hand");
    });

    await test("two listings at once share one run (each id asked once)", async () => {
        setTag(A, null);
        setTag(B, "");
        bus.asked = [];
        const [x, y] = await Promise.all([call("GET", "/"), call("GET", "/ledger")]);
        assert.strictEqual(x.status, 200);
        assert.strictEqual(y.status, 200);
        assert.deepStrictEqual([...bus.asked].sort(), [A, B]);
        assert.strictEqual(tagOf(A), "alice");
        assert.strictEqual(tagOf(B), "bob");
    });

    await test("a slow Discord does not hold the page past the wait; the name lands after", async () => {
        setTag(A, null);
        bus.delayMs = 300;
        const t0 = Date.now();
        await supporters.namesReady(50);
        assert.ok(Date.now() - t0 < 250, "returned at the wait, not at Discord's answer");
        assert.strictEqual(tagOf(A), null);
        await supporters.fillTags(); // the same run, still going
        bus.delayMs = 0;
        assert.strictEqual(tagOf(A), "alice");
    });

    await test("added from the page while the bus is down: no name, then filled on a later listing", async () => {
        const NEW = "100000000000000005";
        bus.down = true;
        const r = await call("POST", "/", { userId: NEW, bankCode: "MBBank", bankBin: "970422", accountNumber: "0123456789" });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.supporter.userTag, null);
        bus.down = false;
        bus.names.set(NEW, "newbie");
        const list = await call("GET", "/");
        assert.strictEqual(list.body.supporters.find((s) => s.userId === NEW).userTag, "newbie");
    });

    server.close();
    sharedStore.close?.();
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(failures ? `\n${failures} failed` : "\nall passed");
    process.exit(failures ? 1 : 0);
})();

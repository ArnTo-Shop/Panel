#!/usr/bin/env node
/**
 * Checks for monthly quest failures (server/services/questMonthly.js): a token that
 * dies during a pass or the enroll scan stays on /quests as "token_dead" with its
 * reason — after the pass has moved on, on a fresh GET and after a restart — until a
 * pass gets through or the plan is activated again; other failures show as "error".
 * Reasons are English on the panel and Vietnamese on /api/external/quests (arnto-auto
 * shows them to buyers). Discord, the proxy pool and the callbacks are stubbed.
 * Run:  node scripts/questMonthly.test.js
 */

const path = require("path");
const assert = require("assert");
const express = require("express");

// ── Stubs ────────────────────────────────────────────────────────────────────
const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, "..", "server", rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

// In-memory stand-in for server/db (same merge semantics as QuickDB.js).
const store = new Map();
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const match = (e, q) => Object.keys(q).every((k) => e[k] === q[k]);
const db = {
    get: async (k) => clone(store.get(k)) ?? null,
    set: async (k, v) => void store.set(k, clone(v)),
    create: async (m, d) => {
        store.set(m, [...(store.get(m) || []), clone(d)]);
        return d;
    },
    findOne: async (m, q) => clone((store.get(m) || []).find((e) => match(e, q))),
    findOneAndUpdate: async (m, q, d) => {
        const arr = store.get(m) || [];
        const i = arr.findIndex((e) => match(e, q));
        if (i === -1) return null;
        arr[i] = { ...arr[i], ...clone(d) };
        return clone(arr[i]);
    },
    findOneAndDelete: async (m, q) => void store.set(m, (store.get(m) || []).filter((e) => !match(e, q))),
};
stub("db", db);

// Discord: each token says how it behaves ("dead", "dead-mid", "down", anything else = fine).
const discord = { quests: [] };
class QuestAutocompleter {
    constructor(api) {
        this.api = api;
        this.completedIds = new Set();
    }
    async fetchQuests() {
        if (this.api.token === "dead-mid") throw Object.assign(new Error("HTTP 401"), { invalidToken: true });
        return discord.quests;
    }
    async autoAccept(q) {
        return q;
    }
}
stub("services/questEngine", {
    QuestAutocompleter,
    // Same shape as the real one: English `reason` for the panel, `reasonVi` for arnto-auto.
    resolveDiscordAccount: async (token) => {
        if (token === "dead") {
            return { ok: false, invalidToken: true, reason: "Discord did not accept the token (HTTP 401)", reasonVi: "Token không hợp lệ (HTTP 401)" };
        }
        if (token === "down") {
            return { ok: false, invalidToken: false, reason: "Could not reach Discord: ECONNRESET", reasonVi: "Không kết nối được Discord: ECONNRESET" };
        }
        if (token === "moved") return { ok: true, api: { token }, accountId: "444", username: "moved" };
        return { ok: true, api: { token }, accountId: "111", username: "khai" };
    },
    isInvalidTokenError: (e) => !!e?.invalidToken,
    summarizeQuest: (q) => q,
    warmBuildNumber: () => {},
    _fields: { isEnrolled: () => true, isCompleted: () => true, isCompletable: () => true, getQuestName: () => "", getTaskType: () => "" },
});
// No egress route unless a test sets some: a pass then runs one account at a time.
let ROUTES = [];
const leasedOn = []; // { token, route } per acquire()
stub("services/proxyPool", {
    acquire: async (token, { route = null } = {}) => {
        leasedOn.push({ token, route });
        return { agent: null, release: () => {} };
    },
    agentForKey: async () => null,
    activeRoutes: async () => ROUTES,
    homeRoute: (key, ids) => (ids.length ? ids[0] : null),
});
const webhooks = [];
stub("services/callbackService", { send: (url, botId, event) => webhooks.push(event) });
stub("services/lifecycle", { guard: (fn) => fn, isActive: () => true });
stub("services/discordBus", { handlerOf: () => null });

const questService = require("../server/services/questService");
const questSettings = require("../server/services/questSettings");
const questMonthly = require("../server/services/questMonthly");
const router = require("../server/routes/quests");
const external = require("../server/routes/questsExternal");

const events = [];
questService.bus.on("event", (e) => events.push(e));

// Swap the stored token, as a buyer sending a new one would (via activate()).
const plan = (token, ref = "buyer") => questMonthly.activate({ token, months: 1, ref, webhookBotId: "auto" });
const setToken = async (token) => {
    // activate() would resolve it (a dead one is refused), so write the record directly.
    const crypto = require("crypto");
    const key = crypto.createHash("sha256").update(process.env.QUEST_ENC_SECRET || process.env.JWT_SECRET || "quest-fallback-secret").digest();
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([c.update(token, "utf8"), c.final()]);
    await db.findOneAndUpdate("quest_monthly", { accountId: "111" }, {
        tokenEncrypted: enc.toString("base64"),
        tokenIv: iv.toString("base64"),
        tokenTag: c.getAuthTag().toString("base64"),
    });
};

let server;
// GET / on the /quests router — what the page loads.
const listAccounts = () =>
    new Promise((resolve, reject) => {
        const req = require("http").get({ port: server.address().port, path: "/", agent: false }, (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            res.on("end", () => resolve(JSON.parse(body)));
        });
        req.on("error", reject);
    });
// POST with a JSON body — /start on the panel router, /external/* = what arnto-auto calls.
const post = (p, body) =>
    new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = require("http").request(
            { port: server.address().port, path: p, method: "POST", agent: false, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
            (res) => {
                let out = "";
                res.on("data", (c) => (out += c));
                res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(out) }));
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
    await questSettings.update({ accountDelaySec: 0 });
    const app = express();
    app.use(express.json());
    app.use("/external", external);
    app.use(router);
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    await plan("good");

    console.log("questMonthly — failures stay on /quests");

    await test("a token rejected at the start of the pass stays token_dead on the list", async () => {
        await setToken("dead");
        webhooks.length = events.length = 0;
        const res = await questMonthly.runBatch();
        assert.strictEqual(res.failed.length, 1);
        assert.strictEqual(res.failed[0].status, "token_dead");
        assert.strictEqual(res.failed[0].username, "khai");
        const [a] = await listAccounts();
        assert.strictEqual(a.status, "token_dead");
        assert.match(a.error, /rejected the token/);
        assert.ok(a.errorAt > 0);
        // The live event carries the reason; the buyer is told once.
        const ev = events.find((e) => e.type === "status");
        assert.strictEqual(ev.status, "token_dead");
        assert.match(ev.error, /rejected the token/);
        assert.deepStrictEqual(webhooks.map((w) => w.status), ["token_dead"]);
        // Not reverted to the idle badge afterwards.
        assert.ok(!events.some((e) => e.type === "status" && e.status === "monthly"));
    });

    await test("the scheduler card keeps the failed account after the pass, also after a restart", async () => {
        await setToken("dead");
        await questMonthly.runNow();
        await new Promise((r) => setTimeout(r, 50));
        const st = await questMonthly.status();
        assert.strictEqual(st.run.current, null);
        assert.strictEqual(st.run.last.failed.length, 1);
        assert.strictEqual(st.run.last.failed[0].status, "token_dead");
        const saved = await db.get("quest_monthly_last_result");
        assert.strictEqual(saved.run.failed[0].accountId, "111");
    });

    await test("a token that dies mid-pass is token_dead too", async () => {
        await setToken("good");
        await questMonthly.runBatch();
        assert.strictEqual((await listAccounts())[0].status, "monthly");
        await setToken("dead-mid");
        await questMonthly.runBatch();
        const [a] = await listAccounts();
        assert.strictEqual(a.status, "token_dead");
        assert.match(a.error, /rejected the token/);
    });

    await test("Discord unreachable shows as error with its reason, in English", async () => {
        await setToken("down");
        await questMonthly.runBatch();
        const [a] = await listAccounts();
        assert.strictEqual(a.status, "error");
        assert.strictEqual(a.error, "Could not reach Discord: ECONNRESET");
    });

    await test("a refused token: English on the panel, Vietnamese for arnto-auto's buyer", async () => {
        // arnto-auto puts this error in the buyer's "Kích hoạt thất bại" embed.
        const ext = await post("/external/monthly", { token: "dead", months: 1, ref: "buyer" });
        assert.strictEqual(ext.status, 401);
        assert.strictEqual(ext.body.error, "Token không hợp lệ (HTTP 401)");
        const extDown = await post("/external/start", { token: "down" });
        assert.strictEqual(extDown.status, 502);
        assert.strictEqual(extDown.body.error, "Không kết nối được Discord: ECONNRESET");
        const panel = await post("/start", { token: "dead", mode: "monthly" });
        assert.strictEqual(panel.status, 401);
        assert.strictEqual(panel.body.error, "Discord did not accept the token (HTTP 401)");
        const preview = await post("/preview", { token: "down" });
        assert.strictEqual(preview.body.error, "Could not reach Discord: ECONNRESET");
    });

    await test("a pass that gets through clears it", async () => {
        await setToken("dead");
        await questMonthly.runBatch();
        await setToken("good");
        events.length = 0;
        await questMonthly.runBatch();
        const [a] = await listAccounts();
        assert.strictEqual(a.status, "monthly");
        assert.strictEqual(a.error, null);
        const last = events.filter((e) => e.type === "status").pop();
        assert.strictEqual(last.status, "monthly");
        assert.strictEqual(last.error, null);
    });

    await test("a new working token via activate() clears it", async () => {
        await setToken("dead");
        await questMonthly.runBatch();
        await plan("good-new");
        const [a] = await listAccounts();
        assert.strictEqual(a.status, "monthly");
        assert.strictEqual(a.error, null);
    });

    await test("the enroll scan records a dead token without messaging the buyer", async () => {
        await setToken("dead");
        webhooks.length = 0;
        const res = await questMonthly.runEnrollScan();
        assert.strictEqual(res.failed.length, 1);
        const [a] = await listAccounts();
        assert.strictEqual(a.status, "token_dead");
        assert.strictEqual(webhooks.length, 0);
    });

    await test("parallel failures are all kept", async () => {
        await db.create("quest_monthly", { ...(await db.findOne("quest_monthly", { accountId: "111" })), accountId: "222", username: "nghi" });
        await db.create("quest_monthly", { ...(await db.findOne("quest_monthly", { accountId: "111" })), accountId: "333", username: "tam" });
        // Three egress routes: the three accounts run side by side, one per route.
        ROUTES = ["r1", "r2", "r3"];
        leasedOn.length = 0;
        await questMonthly.runBatch();
        const errors = await db.get("quest_monthly_outcome");
        assert.deepStrictEqual(Object.keys(errors).sort(), ["111", "222", "333"]);
        assert.deepStrictEqual(leasedOn.map((l) => l.route).sort(), ["r1", "r2", "r3"]);
        ROUTES = [];
    });

    await test("the scheduler card says how many run at a time; a stored concurrency is dropped", async () => {
        // What the live panel has stored: the old typed number, 1. A fresh copy of the
        // module (the shared one has its settings cached) must not read it as a cap.
        const stored = { ...store.get("quest_settings") };
        store.set("quest_settings", { ...stored, concurrency: 1 });
        delete store.get("quest_settings").parallelLimit;
        const settingsPath = require.resolve("../server/services/questSettings");
        const shared = require.cache[settingsPath];
        delete require.cache[settingsPath];
        const fresh = require(settingsPath);
        require.cache[settingsPath] = shared;
        const read = await fresh.get();
        assert.strictEqual("concurrency" in read, false);
        assert.strictEqual(read.parallelLimit, 0);
        await fresh.update({ accountDelaySec: read.accountDelaySec });
        assert.strictEqual("concurrency" in store.get("quest_settings"), false, "a save drops it from the database too");
        store.set("quest_settings", stored);
        ROUTES = ["r1", "r2", "r3", "r4"];
        let st = await questMonthly.status();
        assert.strictEqual(st.run.routes, 4);
        assert.strictEqual(st.run.parallel, 4);
        await questSettings.update({ parallelLimit: 2 });
        st = await questMonthly.status();
        assert.strictEqual(st.run.parallel, 2);
        ROUTES = [];
        await questSettings.update({ parallelLimit: 0 });
        st = await questMonthly.status();
        assert.strictEqual(st.run.routes, 0);
        assert.strictEqual(st.run.parallel, 1, "no route: one at a time, going out directly");
        await assert.rejects(questSettings.update({ parallelLimit: -1 }), /0–50/);
    });

    await test("removing the plan drops its error", async () => {
        await questMonthly.remove("222");
        const errors = await db.get("quest_monthly_outcome");
        assert.ok(!errors["222"]);
        assert.ok(errors["333"]);
    });

    console.log("questMonthly — a plan moved in from arnto-auto (expiresAt)");
    const DAY = 24 * 60 * 60 * 1000;

    await test("a new plan ends exactly at expiresAt, months ignored", async () => {
        const until = new Date(Date.now() + 21 * DAY).toISOString();
        const res = await post("/external/monthly", { token: "moved", months: 1, ref: "buyer2", expiresAt: until });
        assert.strictEqual(res.status, 201);
        assert.strictEqual(res.body.monthlyExpiresAt, until);
        assert.strictEqual(res.body.months, 0);
        const rec = await db.findOne("quest_monthly", { accountId: "444" });
        assert.strictEqual(rec.monthlyExpiresAt, until);
        assert.strictEqual(rec.ref, "buyer2");
    });

    await test("on an active plan the time left is added on top", async () => {
        const before = new Date((await db.findOne("quest_monthly", { accountId: "111" })).monthlyExpiresAt).getTime();
        const t0 = Date.now();
        const res = await post("/external/monthly", { token: "good", months: 1, expiresAt: new Date(t0 + 10 * DAY).toISOString() });
        const t1 = Date.now();
        assert.strictEqual(res.status, 201);
        const after = new Date(res.body.monthlyExpiresAt).getTime();
        // before + (until − now), where "now" is somewhere between t0 and t1.
        assert.ok(after <= before + 10 * DAY && after >= before + 10 * DAY - (t1 - t0), `${after - before}`);
    });

    await test("a past or unreadable expiresAt is refused and changes nothing", async () => {
        const rec = await db.findOne("quest_monthly", { accountId: "444" });
        for (const expiresAt of [new Date(Date.now() - DAY).toISOString(), "soon"]) {
            const res = await post("/external/monthly", { token: "moved", months: 1, expiresAt });
            assert.strictEqual(res.status, 400);
            assert.match(res.body.error, /Hạn gói/); // arnto-auto gets the Vietnamese text
        }
        assert.strictEqual((await db.findOne("quest_monthly", { accountId: "444" })).monthlyExpiresAt, rec.monthlyExpiresAt);
        await assert.rejects(questMonthly.activate({ token: "moved", expiresAt: "soon" }), /must be a date in the future/);
    });

    await test("the move brings the payments made meanwhile; a bad list is a 400 and changes nothing", async () => {
        const until = (await db.findOne("quest_monthly", { accountId: "444" })).monthlyExpiresAt;
        const bad = await post("/external/monthly", {
            token: "moved",
            months: 1,
            expiresAt: new Date(Date.now() + 5 * DAY).toISOString(),
            orders: [{ id: "L1", price: 0 }],
        });
        assert.strictEqual(bad.status, 400);
        assert.strictEqual((await db.findOne("quest_monthly", { accountId: "444" })).monthlyExpiresAt, until);
        const res = await post("/external/monthly", {
            token: "moved",
            months: 1,
            ref: "200000000000000002",
            expiresAt: new Date(Date.now() + 5 * DAY).toISOString(),
            orders: [{ id: "L1", price: 50000, months: 1, paidAt: Date.now() - DAY }],
        });
        assert.strictEqual(res.status, 201);
        assert.strictEqual(res.body.ordersBooked, 1);
        assert.ok((await db.get("auto_shop_orders")).some((r) => r.externalId === "questMonthly:L1"));
    });

    await test("without expiresAt, months still work as before", async () => {
        const before = new Date((await db.findOne("quest_monthly", { accountId: "444" })).monthlyExpiresAt).getTime();
        const res = await post("/external/monthly", { token: "moved", months: 2 });
        assert.strictEqual(res.body.months, 2);
        assert.strictEqual(new Date(res.body.monthlyExpiresAt).getTime(), before + 60 * DAY);
    });

    console.log("questMonthly — Add time (owner, free, stored token)");

    await test("extend adds whole months on top of an active plan, no token needed", async () => {
        await plan("good"); // 111 active, token fresh
        const before = new Date((await db.findOne("quest_monthly", { accountId: "111" })).monthlyExpiresAt).getTime();
        const res = await questMonthly.extend("111", { months: 2 });
        assert.strictEqual(res.accountId, "111");
        assert.strictEqual(res.months, 2);
        const after = new Date(res.monthlyExpiresAt).getTime();
        assert.strictEqual(after, before + 60 * DAY);
        // Written to the record.
        assert.strictEqual((await db.findOne("quest_monthly", { accountId: "111" })).monthlyExpiresAt, res.monthlyExpiresAt);
    });

    await test("extend revives an expired plan from now, not from the old end date", async () => {
        await db.findOneAndUpdate("quest_monthly", { accountId: "111" }, { monthlyExpiresAt: new Date(Date.now() - DAY).toISOString() });
        const t0 = Date.now();
        const res = await questMonthly.extend("111", { months: 1 });
        const t1 = Date.now();
        const after = new Date(res.monthlyExpiresAt).getTime();
        assert.ok(after >= t0 + 30 * DAY && after <= t1 + 30 * DAY, `${after - t0}`);
    });

    await test("extend needs at least one month and a plan that still exists", async () => {
        await assert.rejects(questMonthly.extend("111", { months: 0 }), /at least one month/);
        await assert.rejects(questMonthly.extend("nope", { months: 1 }), /no monthly plan/);
    });

    await test("extend refuses a plan already past its renew week", async () => {
        await db.findOneAndUpdate("quest_monthly", { accountId: "111" }, { monthlyExpiresAt: new Date(Date.now() - 40 * DAY).toISOString() });
        await assert.rejects(questMonthly.extend("111", { months: 1 }), /no monthly plan/);
    });

    server.close();
    console.log(failures ? `\n${failures} failing` : "\nall passed");
    process.exit(failures ? 1 : 0);
})();

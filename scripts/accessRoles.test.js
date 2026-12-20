#!/usr/bin/env node
/**
 * Checks for what each role sees on the routes the role table limits (user,
 * 2026-12-20): Supporters without "See money" (no balances, bank accounts,
 * history, Adjust or Pay; bank details kept on edit), Stock without "See the
 * goods" (no item content in the list, the deliveries or a delivery's answer),
 * Sellers (deleting takes its grant), Forms settings and the Handbook channel
 * (grants), and User information (/api/me: only the person asking, their own
 * salary when they are on the Supporters page).
 * The services behind the routes are stand-ins; the role table is the real one
 * (services/accessRoles.js), on a throwaway shared.sqlite.
 * Run:  node scripts/accessRoles.test.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");
const express = require("express");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "roles-test-"));
process.env.SHARED_DB_PATH = path.join(TMP, "shared.sqlite");
process.env.JWT_SECRET = "test-secret-for-access-roles";

const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, "..", "server", rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
stub("db", { get: async () => null, set: async () => {}, find: async () => [], findOne: async () => null });

// ── Stand-ins ────────────────────────────────────────────────────────────────
const LAN = "953525563878948914";
const SUPPORTER = {
    userId: LAN,
    userTag: "lan",
    bank: { code: "MB", bin: "970422" },
    accountNumber: "0123456789",
    accountName: "NGUYEN VAN LAN",
    note: "ca sáng",
    balance: 150000,
    owed: [{ sellerId: "arnto", amount: 150000 }],
    earned: 450000,
    paid: 300000,
    orders: 9,
    lastPayoutAt: 5,
    active: true,
    joinedAt: 1,
};
const calls = [];
stub("services/supporterService", {
    status: () => ({ imported: true, active: 1, owed: 150000, busReady: true, handler: "shop" }),
    namesReady: async () => {},
    list: () => [{ ...SUPPORTER }],
    get: (id) => {
        if (id !== LAN) throw Object.assign(new Error("Not a supporter"), { status: 404 });
        return { ...SUPPORTER };
    },
    ledger: ({ userId } = {}) => [{ id: 1, userId: userId || LAN, kind: "salary", amount: 50000, balance: 150000, sellerId: "arnto", orderId: "arnto_7", createdAt: 3 }],
    update: (id, body) => (calls.push(["update", id, body]), { ...SUPPORTER, note: body.note ?? SUPPORTER.note }),
    add: async (body) => ({ supporter: { ...SUPPORTER, userId: body.userId }, entry: { kind: "joined", balance: 0 } }),
    credit: () => (calls.push(["credit"]), { ok: true }),
    payout: () => (calls.push(["payout"]), { ok: true }),
    remove: async () => ({ ok: true }),
    syncRoles: async () => ({}),
    getSettings: () => ({}),
    setSettings: () => ({}),
});
stub("services/ticketMenuService", {
    get: () => ({ sellers: [{ id: "arnto", name: "ArnTo" }], products: [] }),
    sellerFor: () => null,
    createSeller: (b) => ({ id: b.id }),
    updateSeller: (id) => ({ id }),
    deleteSeller: (id) => (calls.push(["deleteSeller", id]), { removed: id }),
});
stub("services/stockService", {
    status: () => ({}),
    listProducts: () => [],
    DEFAULT_MESSAGE: "",
    listItems: () => [
        { id: 1, content: "mail1@gmail.com:pass1", status: "available", addedAt: 1 },
        { id: 2, content: "mail2@gmail.com:pass2", status: "reserved", addedAt: 2 },
    ],
    deliver: async () => ({ delivered: true, deliveryId: 9, product: "Gmail", item: "mail1@gmail.com:pass1", remaining: 1 }),
    listDeliveries: () => [{ id: 9, productName: "Gmail", buyerId: LAN, staffTag: "lan", status: "delivered", content: "mail1@gmail.com:pass1" }],
    extendDelivery: () => ({ id: 9, content: "mail1@gmail.com:pass1", expiresAt: 10 }),
    setDeliveryReminders: () => ({ id: 9, content: "mail1@gmail.com:pass1" }),
});
stub("services/formService", { get: () => ({ items: [], settings: {} }), updateSettings: (b) => (calls.push(["formSettings"]), b) });
stub("services/handbookService", { get: () => ({}), setChannel: () => (calls.push(["handbookChannel"]), { ok: true }) });
stub("services/botMessages", { status: () => ({}), targets: () => ({}), reload: () => ({}) });

const panelLog = require("../server/services/panelLog");
panelLog.add = () => {};
const roles = require("../server/services/accessRoles");

// Who is asking, as pageAuth / signedInAuth would leave it on req.auth.
const as = (role, extra = {}) =>
    role === "owner"
        ? { kind: "owner", username: "admin" }
        : { kind: "staff", staff: { userId: LAN, userTag: "lan", avatar: null, role, addedAt: 1, lastLoginAt: 2, ...roles.of(role), ...extra }, session: { id: "sess1", expiresAt: 9 } };

let who = as("owner");
const app = express();
app.use(express.json());
app.use((req, _res, next) => ((req.auth = typeof who === "function" ? who() : who), next()));
app.use("/api/supporters", require("../server/routes/supporters").panel);
app.use("/api/stock", require("../server/routes/stock"));
app.use("/api/sellers", require("../server/routes/sellers"));
app.use("/api/forms", require("../server/routes/forms").panel);
app.use("/api/handbook", require("../server/routes/handbook"));
app.use("/api/me", require("../server/routes/me"));
app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));

let port;
const call = (method, url, body) =>
    new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request(
            { host: "127.0.0.1", port, path: url, method, agent: false, headers: data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {} },
            (res) => {
                let out = "";
                res.on("data", (c) => (out += c));
                res.on("end", () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : null }));
            },
        );
        req.on("error", reject);
        if (data) req.write(data);
        req.end();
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
const MONEY = ["bank", "accountNumber", "accountName", "balance", "owed", "earned", "paid", "lastPayoutAt"];

(async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    port = server.address().port;

    console.log("supporters");

    await test("the owner and admins see the money", async () => {
        for (const r of ["owner", "admin"]) {
            who = as(r);
            const list = await call("GET", "/api/supporters");
            for (const k of MONEY) assert.ok(k in list.body.supporters[0], `${r}: ${k}`);
            assert.strictEqual((await call("GET", "/api/supporters/status")).body.owed, 150000);
            assert.strictEqual((await call("GET", "/api/supporters/ledger")).status, 200);
        }
    });

    await test("staff see the people, not their money", async () => {
        who = as("staff");
        const list = await call("GET", "/api/supporters");
        const s = list.body.supporters[0];
        for (const k of MONEY) assert.ok(!(k in s), k);
        assert.strictEqual(s.userTag, "lan");
        assert.strictEqual(s.orders, 9);
        assert.ok(!JSON.stringify(list.body).includes("0123456789"));
        const st = (await call("GET", "/api/supporters/status")).body;
        assert.ok(!("owed" in st));
        assert.strictEqual(st.active, 1);
        assert.ok(!("balance" in (await call("GET", `/api/supporters/${LAN}`)).body));
        const ledger = await call("GET", "/api/supporters/ledger");
        assert.strictEqual(ledger.status, 403);
        assert.match(ledger.body.error, /money/);
    });

    await test("without the money: no Adjust or Pay, and an edit keeps the bank details", async () => {
        roles.setRole("staff", { perms: { supporters: "edit" } });
        who = () => as("staff");
        calls.length = 0;
        assert.strictEqual((await call("POST", `/api/supporters/${LAN}/credit`, { kind: "add", amount: 1000 })).status, 403);
        assert.strictEqual((await call("POST", `/api/supporters/${LAN}/payout`, {})).status, 403);
        assert.ok(!calls.some(([k]) => k === "credit" || k === "payout"));
        const put = await call("PUT", `/api/supporters/${LAN}`, { note: "ca tối", bankCode: "VCB", bankBin: "970436", accountNumber: "999", accountName: "X" });
        assert.strictEqual(put.status, 200);
        assert.deepStrictEqual(calls.at(-1), ["update", LAN, { note: "ca tối" }]);
        assert.ok(!("balance" in put.body));
        const added = await call("POST", "/api/supporters", { userId: "700000000000000040", bankCode: "MB", bankBin: "970422", accountNumber: "1234" });
        assert.ok(!("accountNumber" in added.body.supporter));
        assert.ok(!("entry" in added.body));
        // With the money ticked, all of it is back.
        roles.setRole("staff", { grants: { "supporters.money": true } });
        assert.strictEqual((await call("POST", `/api/supporters/${LAN}/credit`, { kind: "add", amount: 1000 })).status, 200);
        roles.resetRole("staff");
    });

    console.log("stock");

    await test("supporters see what is in stock and who delivered, never the goods", async () => {
        who = as("supporter");
        const items = (await call("GET", "/api/stock/products/1/items")).body.items;
        assert.strictEqual(items.length, 2);
        assert.ok(items.every((i) => !("content" in i)));
        assert.deepStrictEqual(items.map((i) => i.status), ["available", "reserved"]);
        const d = (await call("GET", "/api/stock/deliveries")).body.deliveries[0];
        assert.ok(!("content" in d));
        assert.strictEqual(d.staffTag, "lan");
        assert.ok(!JSON.stringify(d).includes("pass1"));
    });

    await test("a role without the goods but with Edit delivers without seeing the item", async () => {
        roles.setRole("staff", { grants: { "stock.items": false } });
        who = () => as("staff");
        const out = await call("POST", "/api/stock/deliver", { productId: 1, buyerId: LAN });
        assert.strictEqual(out.status, 200);
        assert.ok(!("item" in out.body));
        assert.strictEqual(out.body.remaining, 1);
        assert.ok(!("content" in (await call("POST", "/api/stock/deliveries/9/extend", { days: 1 })).body));
        assert.ok(!("content" in (await call("POST", "/api/stock/deliveries/9/reminders", { enabled: true })).body));
        roles.resetRole("staff");
    });

    await test("staff (by default) and the owner see the goods", async () => {
        for (const r of ["staff", "owner"]) {
            who = as(r);
            assert.strictEqual((await call("GET", "/api/stock/products/1/items")).body.items[0].content, "mail1@gmail.com:pass1");
            assert.strictEqual((await call("POST", "/api/stock/deliver", { productId: 1, buyerId: LAN })).body.item, "mail1@gmail.com:pass1");
        }
    });

    console.log("sellers, forms, handbook");

    await test("deleting a seller takes its grant — admins do not hold it by default", async () => {
        calls.length = 0;
        who = as("admin");
        const r = await call("DELETE", "/api/sellers/arnto");
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.error, "You may not delete sellers");
        assert.strictEqual(calls.length, 0);
        roles.setRole("admin", { grants: { "sellers.delete": true } });
        who = () => as("admin");
        assert.strictEqual((await call("DELETE", "/api/sellers/arnto")).status, 200);
        roles.resetRole("admin");
        who = as("owner");
        assert.strictEqual((await call("DELETE", "/api/sellers/arnto")).status, 200);
        assert.strictEqual(calls.filter(([k]) => k === "deleteSeller").length, 2);
    });

    await test("form settings and the handbook channel follow their grants", async () => {
        calls.length = 0;
        who = as("staff");
        assert.strictEqual((await call("PUT", "/api/forms/settings", { keepDays: 3 })).status, 200);
        assert.strictEqual((await call("PUT", "/api/handbook/channel", { channelId: "1" })).status, 200);
        roles.setRole("staff", { grants: { "forms.settings": false, "handbook.channel": false } });
        who = () => as("staff");
        const f = await call("PUT", "/api/forms/settings", { keepDays: 3 });
        assert.strictEqual(f.status, 403);
        assert.strictEqual(f.body.error, "You may not change the form settings");
        assert.strictEqual((await call("PUT", "/api/handbook/channel", { channelId: "1" })).status, 403);
        assert.deepStrictEqual(calls.map(([k]) => k), ["formSettings", "handbookChannel"]);
        roles.resetRole("staff");
    });

    console.log("user information");

    await test("a supporter sees their role's pages and their own salary, money included", async () => {
        who = as("supporter");
        const me = (await call("GET", "/api/me")).body;
        assert.strictEqual(me.role, "supporter");
        assert.strictEqual(me.roleLabel, "Supporter");
        assert.deepStrictEqual(me.pages.map((p) => [p.key, p.level]), [["orders", "view"], ["buyers", "view"], ["transcripts", "view"], ["stock", "view"], ["serverCheck", "view"]]);
        assert.deepStrictEqual(me.grants, []);
        assert.deepStrictEqual(me.openPages.map((p) => p.key), ["me", "tools"]);
        assert.strictEqual(me.supporter.balance, 150000);
        assert.strictEqual(me.supporter.accountNumber, "0123456789");
        assert.strictEqual(me.supporter.entries[0].userId, LAN);
        assert.deepStrictEqual(me.sellers, [{ id: "arnto", name: "ArnTo" }]);
        assert.strictEqual(me.sessionId, "sess1");
        assert.ok(Array.isArray(me.sessions) && Array.isArray(me.activity));
    });

    await test("someone who never was a supporter has no salary part; the owner has everything", async () => {
        who = as("staff", { userId: "700000000000000050" });
        const me = (await call("GET", "/api/me")).body;
        assert.strictEqual(me.supporter, null);
        assert.ok(me.pages.some((p) => p.key === "supporters" && p.level === "view"));
        assert.ok(me.grants.some((g) => g.key === "stock.items"));
        who = as("owner");
        const owner = (await call("GET", "/api/me")).body;
        assert.strictEqual(owner.role, "owner");
        assert.strictEqual(owner.everything, true);
        assert.strictEqual(owner.pages.length, roles.PAGES.length);
        assert.strictEqual(owner.supporter, null);
    });

    await new Promise((r) => server.close(r));
    require("../server/services/sharedStore").close();
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(failures ? `\n${failures} failed` : "\nall passed");
    process.exit(failures ? 1 : 0);
})();

#!/usr/bin/env node
/**
 * Checks for the ticket menus (server/services/ticketMenuService.js): seeding
 * from ArnTo-Shop's old menus, services and products with Discord's limits,
 * "Khác" and sellers, telling the shop to re-read, and who may use the routes.
 * Run:  node scripts/ticketMenuService.test.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ticket-menu-test-"));
process.env.SHARED_DB_PATH = path.join(TMP, "shared.sqlite");

// Stand-in for server/db (the page's GET looks up the owner's name).
const dbPath = require.resolve(path.join(__dirname, "..", "server", "db"));
require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { findOne: async (c, q) => (q._id === "shop" ? { name: "ArnTo-Shop" } : null), find: async () => [], get: async () => null },
};

const sharedStore = require("../server/services/sharedStore");
const discordBus = require("../server/services/discordBus");
const menus = require("../server/services/ticketMenuService");

const notified = [];
discordBus.canHandle = (botId, cmd) => botId === "shop" && cmd === "ticketmenu.refresh";
discordBus.notify = async (botId, cmd, payload) => notified.push({ botId, cmd, payload });

const KHAI = "871329074046435338";
const ARNTO = "427399742906040333";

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
const throws = (fn, status) => {
    try {
        fn();
    } catch (err) {
        assert.strictEqual(err.status, status, `expected ${status}, got ${err.status}: ${err.message}`);
        return err;
    }
    throw new Error(`expected a ${status} error`);
};

// What ArnTo-Shop sends the first time it starts (functions/ticketMenu.js).
const legacy = (name, extra = {}) =>
    ["buy", "bh", "sp"].map((type) => ({ type, name, description: `${name} desc`, emoji: "🛒", sellerId: KHAI, ticketPrefixName: name.toLowerCase(), ...extra }));
const IMPORT = {
    services: [
        { key: "buy", label: "Mua Sắm", emoji: "<:Store:1349717844476166144>", ping: "{seller} mua {product}" },
        { key: "bh", label: "Bảo Hành", emoji: "<:Admin_Blink_Rifle27:1349722115879862315>", ping: "{seller} bh {product}", category: "1397481540799168522" },
        { key: "sp", label: "Tư Vấn/Hỗ Trợ", emoji: "<a:chat:1379090437608046685>", ping: "{seller} sp {product}" },
    ],
    legacyProducts: [...legacy("Nitro"), ...legacy("Deco", { sellerId: ARNTO, emoji: "not-an-emoji" }), { type: "bh", name: "Only BH", sellerId: KHAI, ticketPrefixName: "Chỉ BH 1" }],
    other: { label: "Khác", description: "Chọn nếu không thấy", emoji: "<:Dot_Blue83:1349717838142902353>", sellerId: KHAI, suffix: "other" },
    sellers: [
        { id: KHAI, name: "KhaiDev", category: "1349719715500523581" },
        { id: ARNTO, name: "ArnTo", category: "1349719466686287924" },
    ],
};

(async () => {
    console.log("ticketMenuService");

    await test("empty until the shop imports; anyone may read it then", () => {
        const m = menus.get();
        assert.deepStrictEqual([m.imported, m.owner, m.services.length, m.products.length], [false, null, 0, 0]);
        assert.ok(menus.canAccess("anyone"));
    });

    await test("import: the shop's triplets become one product in three menus", () => {
        const r = menus.importFrom("shop", IMPORT);
        assert.deepStrictEqual(r, { imported: true, services: 3, products: 3 });
        const m = menus.get();
        assert.strictEqual(m.owner, "shop");
        assert.deepStrictEqual(m.services.map((s) => [s.key, s.products]), [["buy", 2], ["bh", 3], ["sp", 2]]);
        const nitro = m.products.find((p) => p.name === "Nitro");
        assert.deepStrictEqual(nitro.services, ["buy", "bh", "sp"]);
        assert.strictEqual(nitro.suffix, "nitro");
        assert.strictEqual(m.products.find((p) => p.name === "Deco").emoji, "", "a bad emoji is dropped, not fatal");
        assert.strictEqual(m.products.find((p) => p.name === "Only BH").suffix, "chỉ-bh-1");
        assert.strictEqual(m.services[1].category, "1397481540799168522");
        assert.strictEqual(m.other.sellerId, KHAI);
        assert.strictEqual(m.sellers.length, 2);
        assert.strictEqual(notified.length, 0, "the shop made it — no refresh");
    });

    await test("import runs once; then only the owner may use the menus", () => {
        assert.deepStrictEqual(menus.importFrom("shop", IMPORT), { imported: false, services: 0, products: 0 });
        assert.strictEqual(menus.get().products.length, 3);
        assert.ok(menus.canAccess("shop"));
        assert.ok(!menus.canAccess("assistant"));
    });

    await test("services: validation, edit, order, delete keeps the products", () => {
        throws(() => menus.createService({ key: "Có dấu", label: "x" }), 400);
        throws(() => menus.createService({ key: "buy", label: "x" }), 409);
        throws(() => menus.createService({ key: "nap", label: "" }), 400);
        throws(() => menus.createService({ key: "nap", label: "Nạp", emoji: "abc" }), 400);
        throws(() => menus.createService({ key: "nap", label: "Nạp", category: "123" }), 400);
        let m = menus.createService({ key: "Nap", label: "Nạp game", emoji: "🎮" });
        const nap = m.services.find((s) => s.key === "nap");
        assert.ok(nap.ping.includes("{service}"), "a default ping");
        assert.strictEqual(nap.category, "");
        assert.strictEqual(notified.at(-1).cmd, "ticketmenu.refresh", "a page change tells the shop");

        m = menus.updateService("nap", { label: "Nạp", ping: "{seller} nạp {product}", category: "1397481540799168522", enabled: false });
        assert.deepStrictEqual(
            ["label", "ping", "category", "enabled", "emoji"].map((k) => m.services.find((s) => s.key === "nap")[k]),
            ["Nạp", "{seller} nạp {product}", "1397481540799168522", false, "🎮"],
        );
        m = menus.moveService("nap", 0);
        assert.deepStrictEqual(m.services.map((s) => s.key), ["nap", "buy", "bh", "sp"]);

        menus.createProduct({ name: "Robux", services: ["nap", "sp"] });
        m = menus.deleteService("nap");
        assert.ok(!m.services.some((s) => s.key === "nap"));
        assert.deepStrictEqual(m.products.find((p) => p.name === "Robux").services, ["sp"]);
        throws(() => menus.updateService("nap", { label: "x" }), 404);
    });

    await test("products: services must exist, channel suffix, Discord's 24 per menu", () => {
        throws(() => menus.createProduct({ name: "x", services: ["nope"] }), 404);
        throws(() => menus.createProduct({ name: "x", sellerId: "abc" }), 400);
        const p = menus.createProduct({ name: "Nitro Boost 1 Tháng", sellerId: ARNTO, services: "buy, bh" });
        assert.strictEqual(p.suffix, "nitro-boost-1-tháng");
        assert.deepStrictEqual(p.services, ["buy", "bh"]);
        const edited = menus.updateProduct(p.id, { suffix: "NB 1m!", enabled: false });
        assert.deepStrictEqual([edited.suffix, edited.enabled, edited.name], ["nb-1m", false, "Nitro Boost 1 Tháng"]);

        const shown = menus.get().services.find((s) => s.key === "sp").products;
        for (let i = shown; i < menus.LIMIT; i++) menus.createProduct({ name: `P${i}`, services: ["sp"] });
        const err = throws(() => menus.createProduct({ name: "one too many", services: ["sp"] }), 409);
        assert.ok(err.message.includes("Khác"));
        menus.createProduct({ name: "off ones do not count", services: ["sp"], enabled: false });

        const m = menus.moveProduct(p.id, 0);
        assert.strictEqual(m.products[0].id, p.id);
        menus.deleteProduct(p.id);
        throws(() => menus.deleteProduct(p.id), 404);
    });

    await test("automatic replies: per service + product, switch off, clean up", () => {
        const replies = (key) => menus.get().services.find((s) => s.key === key).replies;
        const p = menus.createProduct({ name: "YouTube", services: ["buy", "bh"] });
        assert.deepStrictEqual(replies("buy"), {}, "none by default");

        const before = notified.length;
        menus.setReply("buy", p.id, { text: "  b cần mua yt mấy tháng ạ\r\n{owner}  " });
        assert.strictEqual(notified.length, before + 1, "the shop re-reads");
        assert.deepStrictEqual(replies("buy"), { [p.id]: { text: "b cần mua yt mấy tháng ạ\n{owner}", enabled: true } });
        assert.deepStrictEqual(replies("bh"), {}, "another service with the same product is untouched");

        menus.setReply("buy", p.id, { enabled: false });
        assert.deepStrictEqual(replies("buy")[p.id], { text: "b cần mua yt mấy tháng ạ\n{owner}", enabled: false }, "off keeps the text");
        menus.setReply("buy", p.id, { text: "tạm ngưng" });
        assert.strictEqual(replies("buy")[p.id].enabled, false, "editing does not switch it on");
        menus.setReply("buy", "other", { text: "bạn cần gì ạ" });
        menus.updateService("buy", { label: "Mua Sắm" }); // /menu knows nothing of replies
        assert.deepStrictEqual(Object.keys(replies("buy")).sort(), [p.id, "other"].sort());

        throws(() => menus.setReply("nope", p.id, { text: "x" }), 404);
        throws(() => menus.setReply("buy", "constructor", { text: "x" }), 404);
        throws(() => menus.setReply("sp", p.id, { text: "x" }), 409);
        throws(() => menus.setReply("buy", p.id, { text: "ạ".repeat(401) }), 400); // 3 bytes each
        menus.setReply("buy", p.id, { text: "ạ".repeat(400) });

        menus.setReply("buy", "other", { text: "  " });
        assert.deepStrictEqual(Object.keys(replies("buy")), [p.id], "an empty text removes it");
        menus.deleteProduct(p.id);
        assert.deepStrictEqual(replies("buy"), {}, "gone with its product");
    });

    await test("settings: Khác and sellers (bulk replace keeps bank + active)", () => {
        let m = menus.updateSettings({ other: { enabled: false, suffix: "Khác Nữa" } });
        assert.deepStrictEqual([m.other.enabled, m.other.suffix, m.other.label, m.other.sellerId], [false, "khác-nữa", "Khác", KHAI]);
        throws(() => menus.updateSettings({ other: { emoji: "x" } }), 400);
        throws(() => menus.updateSettings({ sellers: [{ id: KHAI }, { id: KHAI }] }), 400);
        throws(() => menus.updateSettings({ sellers: [{ name: "no id" }] }), 400);

        // Give KHAI a bank, then a bulk replace that omits bank/active must keep them.
        menus.updateSeller(KHAI, { bank: { bankCode: "MB", account: "0909 123 456", holder: "Khai" }, active: false });
        m = menus.updateSettings({ sellers: [{ id: ARNTO, name: "ArnTo", category: "" }, { id: KHAI, name: "KhaiDev" }] });
        const arnto = m.sellers.find((s) => s.id === ARNTO);
        const khai = m.sellers.find((s) => s.id === KHAI);
        assert.deepStrictEqual(arnto, { id: ARNTO, name: "ArnTo", bank: { bankCode: "", account: "", holder: "" }, category: "", active: true, delegates: [] });
        assert.deepStrictEqual(khai.bank, { bankCode: "MB", account: "0909123456", holder: "Khai" }, "bank kept, spaces dropped");
        assert.strictEqual(khai.active, false, "active kept");
    });

    await test("sellers: CRUD, bank validation, duplicates", () => {
        throws(() => menus.createSeller({ name: "no id" }), 400);
        throws(() => menus.createSeller({ id: "abc" }), 400);
        throws(() => menus.createSeller({ id: ARNTO }), 409); // already there from the bulk replace above
        throws(() => menus.createSeller({ id: "123456789012345678", bank: { account: "12-34" } }), 400);
        throws(() => menus.createSeller({ id: "123456789012345678", category: "123" }), 400);

        const NEW = "555555555555555555";
        let s = menus.createSeller({ id: NEW, name: "New One", bank: { bankCode: "VCB", account: " 11 22 33 ", holder: "Nguyen Van A" }, category: "1349719466686287924", active: false });
        assert.deepStrictEqual(s.bank, { bankCode: "VCB", account: "112233", holder: "Nguyen Van A" });
        assert.strictEqual(s.active, false);
        assert.strictEqual(s.category, "1349719466686287924");
        assert.strictEqual(notified.at(-1).cmd, "ticketmenu.refresh", "a page change tells the shop");

        // A partial update leaves the other bank fields alone.
        s = menus.updateSeller(NEW, { active: true, bank: { holder: "NGUYEN VAN B" } });
        assert.deepStrictEqual(s.bank, { bankCode: "VCB", account: "112233", holder: "NGUYEN VAN B" });
        assert.strictEqual(s.active, true);

        throws(() => menus.updateSeller("000000000000000000", { name: "nope" }), 404);
        const after = menus.deleteSeller(NEW);
        assert.ok(!after.sellers.some((x) => x.id === NEW));
        throws(() => menus.deleteSeller(NEW), 404);
    });

    await test("storage: split into __sellers / __products and a slim __ticketMenu", () => {
        const kv = (name) => JSON.parse(sharedStore.raw().prepare("SELECT value FROM kv WHERE name = ?").get(name).value);
        const menu = kv("__ticketMenu");
        assert.ok(!("products" in menu) && !("sellers" in menu), "the menu doc holds no embedded products/sellers");
        assert.deepStrictEqual(Object.keys(menu).sort(), ["imported", "other", "owner", "services", "updatedAt"]);
        assert.ok(Array.isArray(kv("__products")) && kv("__products").length, "products live in their own row");
        assert.ok(Array.isArray(kv("__sellers")) && kv("__sellers").length, "sellers live in their own row");
        // Composed view still carries the shape ArnTo-Shop reads, sellers a superset.
        const v = menus.get();
        for (const k of ["imported", "services", "products", "other", "sellers", "updatedAt"]) assert.ok(k in v, `view has ${k}`);
        assert.deepStrictEqual(Object.keys(v.sellers[0]).sort(), ["active", "bank", "category", "delegates", "id", "name"]);
    });

    await test("delegates: act for one seller, kept when omitted, sellerFor resolves them", () => {
        const HELPER = "666666666666666666";
        const OTHER = "777777777777777777";
        assert.strictEqual(menus.sellerFor(HELPER), null, "nobody acts for anyone yet");
        assert.strictEqual(menus.sellerFor(ARNTO), ARNTO, "a seller is their own seller");
        assert.strictEqual(menus.sellerFor(""), null);

        throws(() => menus.updateSeller(ARNTO, { delegates: [{ id: "abc" }] }), 400);
        throws(() => menus.updateSeller(ARNTO, { delegates: [{ id: ARNTO }] }), 400);
        throws(() => menus.updateSeller(ARNTO, { delegates: [{ id: HELPER }, { id: HELPER }] }), 400);
        throws(() => menus.updateSeller(ARNTO, { delegates: "nope" }), 400);
        throws(() => menus.updateSeller(ARNTO, { delegates: Array.from({ length: 11 }, (_, i) => ({ id: `1000000000000000${String(i).padStart(2, "0")}` })) }), 400);
        throws(() => menus.updateSeller(ARNTO, { delegates: [{ id: KHAI }] }), 409); // another seller

        const before = notified.length;
        let s = menus.updateSeller(ARNTO, { delegates: [{ id: ` ${HELPER} `, name: "  Relative  " }] });
        assert.deepStrictEqual(s.delegates, [{ id: HELPER, name: "Relative" }]);
        assert.strictEqual(notified.length, before + 1, "the shop re-reads (its /supporter-add uses them)");
        assert.strictEqual(menus.sellerFor(HELPER), ARNTO);
        assert.strictEqual(menus.sellerFor(KHAI), KHAI);
        assert.strictEqual(menus.sellerFor(OTHER), null);

        // One person, one seller; and a delegate cannot become a seller of their own.
        throws(() => menus.updateSeller(KHAI, { delegates: [{ id: HELPER }] }), 409);
        throws(() => menus.createSeller({ id: HELPER, name: "Helper" }), 409);

        // Edits that do not mention delegates keep them: the page's other fields, and
        // the shop's bulk replace (which knows nothing of delegates).
        s = menus.updateSeller(ARNTO, { name: "ArnTo", active: false });
        assert.deepStrictEqual(s.delegates, [{ id: HELPER, name: "Relative" }]);
        const m = menus.updateSettings({ sellers: [{ id: ARNTO, name: "ArnTo" }, { id: KHAI, name: "KhaiDev" }] });
        assert.deepStrictEqual(m.sellers.find((x) => x.id === ARNTO).delegates, [{ id: HELPER, name: "Relative" }]);
        assert.strictEqual(menus.sellerFor(HELPER), ARNTO, "an inactive seller's delegate still acts for them");
        throws(() => menus.updateSettings({ sellers: [{ id: ARNTO, delegates: [{ id: OTHER }] }, { id: KHAI, delegates: [{ id: OTHER }] }] }), 409);

        // The external view (what the shop reads) carries them.
        assert.deepStrictEqual(menus.get().sellers.find((x) => x.id === ARNTO).delegates, [{ id: HELPER, name: "Relative" }]);

        // Removing them ends it at once.
        s = menus.updateSeller(ARNTO, { delegates: [], active: true });
        assert.deepStrictEqual(s.delegates, []);
        assert.strictEqual(menus.sellerFor(HELPER), null);
    });

    await test("delegates: a bad stored row reads cleanly", () => {
        const raw = sharedStore.raw();
        const rows = JSON.parse(raw.prepare("SELECT value FROM kv WHERE name = '__sellers'").get().value);
        rows.find((x) => x.id === KHAI).delegates = [{ id: "bad" }, { id: KHAI }, { id: "888888888888888888" }, { id: "888888888888888888", name: "dup" }, null];
        raw.prepare("UPDATE kv SET value = ? WHERE name = '__sellers'").run(JSON.stringify(rows));
        assert.deepStrictEqual(menus.get().sellers.find((x) => x.id === KHAI).delegates, [{ id: "888888888888888888", name: "" }]);
        assert.strictEqual(menus.sellerFor("888888888888888888"), KHAI);
        menus.updateSeller(KHAI, { delegates: [] });
    });

    await test("routes: the page sees the owner's name; another project's key is refused", async () => {
        const express = require("express");
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => ((req.apiCaller = { botId: req.headers["x-bot"] }), next()));
        const routes = require("../server/routes/ticketMenus");
        app.use("/page", routes.panel);
        app.use("/ext", routes.external);
        const server = app.listen(0);
        const base = `http://127.0.0.1:${server.address().port}`;
        const call = (bot, method, url, body) =>
            new Promise((resolve, reject) => {
                const req = http.request(base + url, { method, agent: false, headers: { "x-bot": bot, "content-type": "application/json" } }, (res) => {
                    let data = "";
                    res.on("data", (c) => (data += c));
                    res.on("end", () => resolve({ status: res.statusCode, json: data.startsWith("{") ? JSON.parse(data) : null }));
                });
                req.on("error", reject);
                req.end(body && JSON.stringify(body));
            });
        try {
            assert.strictEqual((await call("", "GET", "/page/")).json.ownerName, "ArnTo-Shop");
            assert.strictEqual((await call("assistant", "GET", "/ext/")).status, 403);
            assert.strictEqual((await call("", "GET", "/ext/")).status, 403);
            assert.strictEqual((await call("assistant", "POST", "/ext/products", { name: "x" })).status, 403);
            assert.strictEqual((await call("shop", "GET", "/ext/")).json.owner, "shop");
            assert.strictEqual((await call("", "POST", "/page/import", {})).status, 404, "import is the shop's");

            const before = notified.length;
            const made = await call("shop", "POST", "/ext/products", { name: "From /menu", services: ["buy"] });
            assert.strictEqual(made.json.name, "From /menu");
            assert.strictEqual(notified.length, before, "the shop's own change: no refresh");
            // The panel page composes menus only (products are their own page now):
            // it toggles a product's menu membership / shown flag, and that refreshes.
            await call("", "PUT", `/page/products/${made.json.id}/menus`, { enabled: false });
            assert.strictEqual(notified.length, before + 1);
            const replied = await call("", "PUT", "/page/services/buy/replies/other", { text: "hi" });
            assert.deepStrictEqual(replied.json.services.find((s) => s.key === "buy").replies, { other: { text: "hi", enabled: true } });
            assert.strictEqual((await call("shop", "GET", "/ext/")).json.services.find((s) => s.key === "buy").replies.other.text, "hi", "the shop reads it");
            // …and it can no longer create/rename products or touch sellers — those
            // routes are gone from the panel router (Products page / owner-only Sellers).
            assert.strictEqual((await call("", "POST", "/page/products", { name: "x" })).status, 404, "panel does not create products");
            assert.strictEqual((await call("", "POST", "/page/sellers", { id: "1".repeat(18) })).status, 404, "panel does not touch sellers");
            assert.strictEqual((await call("shop", "PUT", "/ext/services/buy", { emoji: "nope" })).status, 400);
        } finally {
            server.closeAllConnections();
            await new Promise((r) => server.close(r));
        }
    });

    sharedStore.close();
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(failures ? `\n${failures} failed` : "\nall passed");
    process.exit(failures ? 1 : 0);
})();

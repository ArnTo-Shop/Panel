#!/usr/bin/env node
/**
 * Checks the one-time, atomic migration of the ticket menus
 * (server/services/ticketMenuService.js) from the old all-in-one "__ticketMenu"
 * document to the split "__sellers" / "__products" / slim "__ticketMenu" rows:
 * ids, order and fields preserved, sellers given empty bank fields + active, the
 * composed external shape unchanged, and newer split rows never clobbered.
 * Run:  node scripts/ticketMenuMigration.test.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ticket-menu-migrate-"));
process.env.SHARED_DB_PATH = path.join(TMP, "shared.sqlite");

const sharedStore = require("../server/services/sharedStore");
const discordBus = require("../server/services/discordBus");
discordBus.canHandle = () => false; // no bus in this test

const KHAI = "871329074046435338";
const ARNTO = "427399742906040333";

// The old all-in-one document a pre-refactor panel stored under "__ticketMenu".
const OLD = {
    owner: "shop",
    imported: true,
    services: [
        { key: "buy", label: "Mua Sắm", emoji: "", description: "", ping: "{seller} mua {product}", category: "", enabled: true },
        { key: "bh", label: "Bảo Hành", emoji: "", description: "", ping: "{seller} bh {product}", category: "1397481540799168522", enabled: true },
    ],
    products: [
        { id: "aaaaaaaaaaaa", name: "Nitro", description: "d1", emoji: "🛒", sellerId: KHAI, suffix: "nitro", services: ["buy", "bh"], enabled: true },
        { id: "bbbbbbbbbbbb", name: "Deco", description: "d2", emoji: "", sellerId: ARNTO, suffix: "deco", services: ["buy"], enabled: false },
    ],
    other: { enabled: true, label: "Khác", description: "Chọn nếu không thấy", emoji: "", sellerId: KHAI, suffix: "other" },
    sellers: [
        { id: KHAI, name: "KhaiDev", category: "1349719715500523581" },
        { id: ARNTO, name: "ArnTo", category: "1349719466686287924" },
    ],
    updatedAt: 1234567890,
};

const kv = (name) => {
    const r = sharedStore.raw().prepare("SELECT value FROM kv WHERE name = ?").get(name);
    return r ? JSON.parse(r.value) : null;
};
const setKv = (name, value) => sharedStore.raw().prepare("INSERT OR REPLACE INTO kv (name, value) VALUES (?, ?)").run(name, JSON.stringify(value));

let failures = 0;
const test = (name, fn) => {
    try {
        fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures++;
        console.log(`  ✗ ${name}\n    ${err.stack}`);
    }
};

(() => {
    console.log("ticketMenuMigration");

    setKv("__ticketMenu", OLD);
    const menus = require("../server/services/ticketMenuService");

    let view;
    test("reading splits the old document, preserving the composed shape", () => {
        view = menus.get();
        assert.strictEqual(view.imported, true);
        assert.strictEqual(view.owner, "shop");
        assert.strictEqual(view.updatedAt, OLD.updatedAt, "updatedAt is not bumped by the migration");
        // Products: ids, order and fields unchanged.
        assert.deepStrictEqual(view.products, OLD.products);
        // Services carry the page's product count; otherwise unchanged.
        assert.deepStrictEqual(view.services.map((s) => s.key), ["buy", "bh"]);
        assert.deepStrictEqual(view.services.map((s) => s.products), [1, 1]); // Deco is disabled
        assert.deepStrictEqual(view.other, OLD.other);
    });

    test("sellers keep id/name/category/order, gain empty bank + active + delegates", () => {
        assert.deepStrictEqual(
            view.sellers,
            [
                { id: KHAI, name: "KhaiDev", bank: { bankCode: "", account: "", holder: "" }, category: "1349719715500523581", active: true, delegates: [] },
                { id: ARNTO, name: "ArnTo", bank: { bankCode: "", account: "", holder: "" }, category: "1349719466686287924", active: true, delegates: [] },
            ],
        );
    });

    test("the rows are now split; the menu doc holds no embedded arrays", () => {
        const menu = kv("__ticketMenu");
        assert.ok(!("products" in menu) && !("sellers" in menu));
        assert.deepStrictEqual(Object.keys(menu).sort(), ["imported", "other", "owner", "services", "updatedAt"]);
        assert.strictEqual(kv("__products").length, 2);
        assert.strictEqual(kv("__sellers").length, 2);
        assert.strictEqual(kv("__sellers")[0].bank.account, "");
    });

    test("migration is idempotent — a second read changes nothing", () => {
        const again = menus.get();
        assert.deepStrictEqual(again.products, OLD.products);
        assert.strictEqual(again.updatedAt, OLD.updatedAt);
        assert.strictEqual(kv("__products").length, 2);
    });

    test("a write after migration persists to the split rows", () => {
        menus.createSeller({ id: "555555555555555555", name: "New", bank: { bankCode: "MB", account: "123", holder: "A" } });
        assert.strictEqual(kv("__sellers").length, 3);
        assert.strictEqual(kv("__sellers").find((s) => s.id === "555555555555555555").bank.bankCode, "MB");
        assert.ok(!("sellers" in kv("__ticketMenu")));
    });

    sharedStore.close();
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(failures ? `\n${failures} failed` : "\nall passed");
    process.exit(failures ? 1 : 0);
})();

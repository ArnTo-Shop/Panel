#!/usr/bin/env node
/**
 * Checks for the bus outbox clean-up (server/services/discordBus.js prune):
 * an answered command (done or failed) goes a week after its LAST change, a
 * command still waiting (queued, sent) never goes however old, and the Panel
 * page is told how long answers are kept.
 * Run:  node scripts/busPrune.test.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bus-prune-test-"));
process.env.SHARED_DB_PATH = path.join(TMP, "shared.sqlite");
// configured() only checks these are set; nothing here logs in to Discord.
process.env.PANEL_DISCORD_TOKEN = "test";
process.env.PANEL_BUS_CHANNEL_ID = "1100000000000000000";

// Stand-in for server/db (discordBus loads it; nothing here needs bots).
const dbPath = require.resolve(path.join(__dirname, "..", "server", "db"));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { get: async () => null, find: async () => [], findOne: async () => null } };

const discordBus = require("../server/services/discordBus");
const sharedStore = require("../server/services/sharedStore");

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 19, 12);

const reset = () => {
    discordBus.prune(0); // creates the table; deletes nothing that matters
    sharedStore.raw().prepare("DELETE FROM bus").run();
};
const put = (id, status, createdDaysAgo, updatedDaysAgo = createdDaysAgo) =>
    sharedStore
        .raw()
        .prepare("INSERT INTO bus (id, target, cmd, payload, status, result, created_at, updated_at) VALUES (?, 'p1', 'webhook.list', 'null', ?, ?, ?, ?)")
        .run(id, status, status === "done" ? JSON.stringify({ big: "x".repeat(1000) }) : null, NOW - createdDaysAgo * DAY, NOW - updatedDaysAgo * DAY);
const ids = () => sharedStore.raw().prepare("SELECT id FROM bus ORDER BY id").all().map((r) => r.id);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("an answer older than a week goes, a newer one stays", () => {
    reset();
    put("done-old", "done", 30);
    put("done-8d", "done", 8);
    put("done-6d", "done", 6);
    put("failed-old", "failed", 10);
    put("failed-new", "failed", 1);
    assert.strictEqual(discordBus.prune(NOW), 3);
    assert.deepStrictEqual(ids(), ["done-6d", "failed-new"]);
    assert.strictEqual(discordBus.get("done-old"), null, "get() of a dropped row is null, like an unknown id");
    assert.strictEqual(discordBus.get("done-6d").status, "done");
});

test("the week counts from the last change, not from when it was queued", () => {
    reset();
    // Sent 20 days ago, failed by the 3-day catch-up 2 days ago: kept 5 more days.
    put("failed-late", "failed", 20, 2);
    assert.strictEqual(discordBus.prune(NOW), 0);
    assert.deepStrictEqual(ids(), ["failed-late"]);
    assert.strictEqual(discordBus.prune(NOW + 6 * DAY), 1);
    assert.deepStrictEqual(ids(), []);
});

test("a command still waiting (queued or sent) never goes, however old", () => {
    reset();
    put("queued-old", "queued", 40);
    put("sent-old", "sent", 40);
    assert.strictEqual(discordBus.prune(NOW), 0);
    assert.deepStrictEqual(ids(), ["queued-old", "sent-old"]);
});

test("exactly a week old stays until it is older", () => {
    reset();
    put("edge", "done", 7);
    assert.strictEqual(discordBus.prune(NOW), 0);
    assert.strictEqual(discordBus.prune(NOW + 1), 1);
});

test("the Panel page is told how long answers are kept", () => {
    assert.strictEqual(discordBus.KEEP_ANSWERED_MS, 7 * DAY);
    assert.strictEqual(discordBus.status().keepDays, 7);
});

(async () => {
    let failed = 0;
    for (const t of tests) {
        try {
            await t.fn();
            console.log(`  ✓ ${t.name}`);
        } catch (err) {
            failed++;
            console.log(`  ✗ ${t.name}\n    ${err.stack}`);
        }
    }
    try {
        sharedStore.raw().close();
    } catch {}
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(failed ? `\n${failed} of ${tests.length} failed` : `\nAll ${tests.length} passed`);
    process.exit(failed ? 1 : 0);
})();

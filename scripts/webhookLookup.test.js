#!/usr/bin/env node
/**
 * Checks for Tools → Webhook lookup (server/services/webhookLookup.js + routes/tools.js):
 * the URL forms people paste (discordapp.com, ptb/canary, /api/v10, /github, thread_id, a
 * .env line, quotes, a bare ID) and what is refused; a working URL gives the webhook, its
 * channel, server and maker; a wrong token or a deleted webhook says so; from the ID alone
 * the panel's bot reads it, or "Missing Access" proves it exists; a channel follower shows
 * what it follows; where this panel uses it (its .env, the Webhooks page, a customer
 * project); the panel bot offline; Discord rate limiting or unreachable — and the token is
 * never in a result or an error. Discord (fetch + the bus client's REST) and the panel's data
 * are stubbed; the fake token is put together at run time.
 * Run:  node scripts/webhookLookup.test.js
 */

const path = require("path");
const http = require("http");
const assert = require("assert");
const express = require("express");

const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, "..", "server", rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

// ── Discord ──────────────────────────────────────────────────────────────────
const apiErr = (status, code, message) => Object.assign(new Error(message), { status, code });
const USER = "200000000000000001";
const GUILD = "300000000000000001";
const CHANNEL = "400000000000000001";
const THREAD = "400000000000000009";
const HOOK = "600000000000000001"; // works; the bot can read it
const HOOK_BADTOKEN = "600000000000000002"; // exists, the URL's token is wrong
const HOOK_GONE = "600000000000000003";
const HOOK_HIDDEN = "600000000000000004"; // the bot: Missing Access
const HOOK_FOLLOW = "600000000000000005"; // a channel follower
const HOOK_ENV = "600000000000000006"; // the panel log's
const HOOK_RATE = "600000000000000007";
const HOOK_NET = "600000000000000008";
const TOKEN = ["tst", "Q".repeat(30), "-", "z".repeat(30)].join("");
const url = (id, rest = "", base = "https://discord.com/api/webhooks") => `${base}/${id}/${TOKEN}${rest}`;

const hookBody = (id, extra = {}) => ({ id, type: 1, name: "Shop log", avatar: "av1", channel_id: CHANNEL, guild_id: GUILD, application_id: null, token: TOKEN, ...extra });

const { Response } = globalThis;
const fetched = [];
global.fetch = async (u) => {
    fetched.push(String(u));
    const m = /^https:\/\/discord\.com\/api\/v10\/webhooks\/(\d+)\/([\w-]+)$/.exec(String(u));
    if (!m) throw new Error(`unexpected fetch ${u}`);
    const [, id, token] = m;
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (id === HOOK_NET) throw new TypeError(`fetch failed for ${u}`);
    if (id === HOOK_RATE) return json(429, { message: "You are being rate limited.", retry_after: 2.4 });
    if (id === HOOK_GONE) return json(404, { message: "Unknown Webhook", code: 10015 });
    if (token !== TOKEN || id === HOOK_BADTOKEN) return json(401, { message: "Invalid Webhook Token", code: 50027 });
    if (id === HOOK_FOLLOW)
        return json(200, hookBody(id, { type: 2, name: "News", token: undefined, source_guild: { id: "300000000000000077", name: "Discord Devs", icon: "gi" }, source_channel: { id: "400000000000000077", name: "updates" } }));
    if ([HOOK, HOOK_ENV].includes(id)) return json(200, hookBody(id));
    return json(404, { message: "Unknown Webhook", code: 10015 });
};

const botCalls = [];
let online = true;
const client = {
    guilds: { cache: new Map([[GUILD, { name: "ArnTo Shop", iconURL: () => "https://cdn/icon.png", memberCount: 5321, features: ["COMMUNITY"], ownerId: "1" }]]) },
    rest: {
        get: async (route) => {
            botCalls.push(route);
            const [, kind, id] = route.split("/");
            if (kind === "webhooks") {
                if (id === HOOK || id === HOOK_BADTOKEN) return hookBody(id, { user: { id: USER, username: "khai", discriminator: "0", global_name: "Khai", avatar: null, public_flags: 0 } });
                if (id === HOOK_GONE) throw apiErr(404, 10015, "Unknown Webhook");
                if (id === HOOK_FOLLOW) throw apiErr(403, 50013, "Missing Permissions");
                throw apiErr(403, 50001, "Missing Access");
            }
            if (kind === "channels") {
                if (id === CHANNEL) return { id, name: "shop-log", type: 0, guild_id: GUILD, topic: null, nsfw: false };
                if (id === THREAD) return { id, name: "order-123", type: 11, guild_id: GUILD };
                throw apiErr(403, 50001, "Missing Access");
            }
            throw new Error(`unexpected route ${route}`);
        },
    },
};
stub("services/discordBus", { discordClient: () => (online ? client : null) });
stub("services/botTools", {
    lookupApp: async (id) => {
        throw Object.assign(new Error(`No Discord application has the ID ${id}`), { status: 404 });
    },
});

// ── The panel's data ─────────────────────────────────────────────────────────
stub("services/buyerService", { profile: async () => ({}) });
stub("services/resellerService", { isReseller: () => false });
stub("services/supporterService", { get: () => null });
stub("db", {
    find: async () => [
        { _id: "p1", name: "Khach Music", customer: { channels: { log: { channelId: CHANNEL, webhookId: HOOK, name: "khach-music-log" }, backup: { webhookId: "600000000000000099" } } } },
        { _id: "p2", name: "Other" },
    ],
});
stub("services/webhookMessages", {
    listedWebhook: (id) => (id === HOOK ? { name: "Shop log", channelName: "shop-log", guildName: "ArnTo Shop", usable: true } : null),
});
process.env.DISCORD_PANEL_LOG_WEBHOOK = url(HOOK_ENV);
// routes/tools.js serves the other tools too; not part of this.
stub("services/videoDownloader", {});
stub("services/fxRates", {});
stub("services/vietqrBanks", {});

const wl = require("../server/services/webhookLookup");
const { panel } = require("../server/routes/tools");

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
const rejects = async (fn, status, re) => {
    try {
        await fn();
    } catch (err) {
        assert.strictEqual(err.status, status, `expected ${status}, got ${err.status}: ${err.message}`);
        if (re) assert.match(err.message, re);
        assert.ok(!err.message.includes(TOKEN), "the token is in the error");
        return;
    }
    throw new Error(`expected HTTP ${status}`);
};
const noToken = (r) => assert.ok(!JSON.stringify(r).includes(TOKEN), "the token is in the result");

(async () => {
    console.log("Webhook lookup");

    await test("the URL forms people paste", () => {
        const want = { id: HOOK, token: TOKEN, threadId: null };
        assert.deepStrictEqual(wl.parseInput(url(HOOK)), want);
        assert.deepStrictEqual(wl.parseInput(url(HOOK, "/", "https://discordapp.com/api/webhooks")), want);
        assert.deepStrictEqual(wl.parseInput(url(HOOK, "", "https://ptb.discord.com/api/v10/webhooks")), want);
        assert.deepStrictEqual(wl.parseInput(url(HOOK, "/github", "https://canary.discord.com/api/webhooks")), want);
        assert.deepStrictEqual(wl.parseInput(`  WEBHOOK_LOG="${url(HOOK)}"  `), want);
        assert.deepStrictEqual(wl.parseInput(url(HOOK, "", "discord.com/api/webhooks")), want);
        assert.deepStrictEqual(wl.parseInput(url(HOOK, `?thread_id=${THREAD}&wait=true`)), { ...want, threadId: THREAD });
        assert.deepStrictEqual(wl.parseInput(HOOK), { id: HOOK, token: null, threadId: null });
    });

    await test("what is not a webhook URL is refused", async () => {
        await rejects(() => wl.lookup(url(HOOK, "", "https://evil.example/api/webhooks")), 400, /not a Discord webhook URL/);
        await rejects(() => wl.lookup(url(HOOK, "", "https://discord.com.evil.example/api/webhooks")), 400, /not a Discord webhook URL/);
        await rejects(() => wl.lookup(url(HOOK, "", "http://discord.com/api/webhooks")), 400, /https/);
        await rejects(() => wl.lookup(`https://discord.com/api/webhooks/${HOOK}/`), 400, /no token/);
        await rejects(() => wl.lookup("https://discord.com/channels/1/2"), 400, /webhook URL/);
        await rejects(() => wl.lookup("hello"), 400);
        await rejects(() => wl.lookup(""), 400);
        await rejects(() => wl.lookup("999999999999999999999"), 400);
    });

    await test("a working URL: the webhook, where it posts, who made it", async () => {
        fetched.length = 0;
        const r = await wl.lookup(url(HOOK));
        assert.strictEqual(r.state, "works");
        assert.strictEqual(r.tokenGiven, true);
        assert.strictEqual(r.webhook.name, "Shop log");
        assert.strictEqual(r.webhook.type, "Incoming");
        assert.strictEqual(r.webhook.avatarUrl, `https://cdn.discordapp.com/avatars/${HOOK}/av1.png?size=128`);
        assert.strictEqual(r.channel.name, "shop-log");
        assert.strictEqual(r.server.name, "ArnTo Shop");
        assert.strictEqual(r.creator.username, "khai");
        assert.strictEqual(r.botRead, true);
        assert.ok(r.createdAt > 1420070400000);
        assert.deepStrictEqual(fetched, [`https://discord.com/api/v10/webhooks/${HOOK}/${TOKEN}`], "the token goes to Discord's webhook path only");
        noToken(r);
    });

    await test("a thread in the URL is looked up too", async () => {
        const r = await wl.lookup(url(HOOK, `?thread_id=${THREAD}`));
        assert.strictEqual(r.threadId, THREAD);
        assert.strictEqual(r.thread.name, "order-123");
    });

    await test("a wrong token: said so, and the bot still tells what the webhook is", async () => {
        const r = await wl.lookup(url(HOOK_BADTOKEN));
        assert.strictEqual(r.state, "bad-token");
        assert.strictEqual(r.webhook.name, "Shop log");
        assert.strictEqual(r.creator.username, "khai");
        noToken(r);
    });

    await test("a deleted webhook", async () => {
        const r = await wl.lookup(url(HOOK_GONE));
        assert.strictEqual(r.state, "deleted");
        assert.strictEqual(r.webhook, null);
        assert.strictEqual(r.channel, null);
    });

    await test("from the ID alone: the bot reads it, or Missing Access proves it exists", async () => {
        fetched.length = 0;
        const found = await wl.lookup(HOOK);
        assert.strictEqual(found.state, "found");
        assert.strictEqual(found.tokenGiven, false);
        assert.strictEqual(found.creator.username, "khai");
        noToken(found);
        assert.strictEqual((await wl.lookup(HOOK_HIDDEN)).state, "hidden");
        assert.strictEqual((await wl.lookup(HOOK_GONE)).state, "deleted");
        assert.deepStrictEqual(fetched, [], "no token, no call without the bot");
    });

    await test("a channel follower shows what it follows", async () => {
        const r = await wl.lookup(url(HOOK_FOLLOW));
        assert.strictEqual(r.webhook.type, "Channel follower");
        assert.deepStrictEqual(r.webhook.follows, {
            channelId: "400000000000000077",
            channelName: "updates",
            guildId: "300000000000000077",
            guildName: "Discord Devs",
            guildIconUrl: "https://cdn.discordapp.com/icons/300000000000000077/gi.png?size=64",
        });
        assert.strictEqual(r.creator, null, "Missing Permissions: no maker");
        assert.strictEqual(r.botRead, false);
    });

    await test("where this panel uses it: .env, Webhooks page, customer project", async () => {
        const env = await wl.lookup(url(HOOK_ENV));
        assert.deepStrictEqual(env.panel.map((p) => p.where), ["Panel .env — DISCORD_PANEL_LOG_WEBHOOK"]);
        noToken(env);
        const hook = await wl.lookup(url(HOOK));
        assert.deepStrictEqual(hook.panel.map((p) => p.where), ["Webhooks page", "Project Khach Music"]);
        assert.match(hook.panel[0].detail, /"Shop log" \(#shop-log in ArnTo Shop\)/);
        assert.strictEqual(hook.panel[1].link, "/bots/p1");
        assert.deepStrictEqual((await wl.lookup(url(HOOK_FOLLOW))).panel, []);
    });

    await test("staff (panel: false): where this panel uses it is left out, the rest stays", async () => {
        const env = await wl.lookup(url(HOOK_ENV), { panel: false });
        assert.strictEqual(env.panel, null);
        assert.ok(!JSON.stringify(env).includes("DISCORD_PANEL_LOG_WEBHOOK"));
        const hook = await wl.lookup(url(HOOK), { panel: false });
        assert.strictEqual(hook.panel, null);
        assert.strictEqual(hook.state, "works");
        assert.ok(!JSON.stringify(hook).includes("Khach Music"));
    });

    await test("the panel's bot offline: the URL still answers; the ID alone cannot", async () => {
        online = false;
        try {
            const r = await wl.lookup(url(HOOK));
            assert.strictEqual(r.state, "works");
            assert.strictEqual(r.discord.online, false);
            assert.deepStrictEqual(r.channel, { id: CHANNEL, hidden: true });
            assert.strictEqual(r.server, null);
            assert.strictEqual(r.creator, null);
            assert.strictEqual((await wl.lookup(HOOK)).state, "unknown");
        } finally {
            online = true;
        }
    });

    await test("rate limited or unreachable: a clear error, never the token", async () => {
        await rejects(() => wl.lookup(url(HOOK_RATE)), 429, /try again in 3s/);
        await rejects(() => wl.lookup(url(HOOK_NET)), 502, /Could not reach Discord/);
    });

    await test("route: POST /api/tools/webhook/lookup", async () => {
        const app = express();
        app.use(express.json());
        app.use("/api/tools", panel);
        const server = await new Promise((res) => {
            const s = app.listen(0, () => res(s));
        });
        const post = (body) =>
            new Promise((resolve, reject) => {
                const data = JSON.stringify(body);
                const req = http.request(
                    { port: server.address().port, path: "/api/tools/webhook/lookup", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
                    (res) => {
                        let s = "";
                        res.on("data", (c) => (s += c));
                        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(s) }));
                    },
                );
                req.on("error", reject);
                req.end(data);
            });
        try {
            const bad = await post({ url: "nope" });
            assert.strictEqual(bad.status, 400);
            assert.match(bad.body.error, /webhook URL/);
            const ok = await post({ url: url(HOOK) });
            assert.strictEqual(ok.status, 200);
            assert.strictEqual(ok.body.state, "works");
            noToken(ok.body);
        } finally {
            server.close();
        }
    });

    console.log(failures ? `\n${failures} failed` : "\nall passed");
    process.exit(failures ? 1 : 0);
})();

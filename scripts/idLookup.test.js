#!/usr/bin/env node
/**
 * Checks for Tools → Discord ID lookup (server/services/idLookup.js + routes/tools.js):
 * the snowflake decodes like Discord's own documented example; users are shaped (avatar,
 * banner, decoration, server tag, public badges, the spammer flag) and bots get their
 * application; a server is found through the panel bot's own servers, the preview or the
 * widget — "Widget Disabled" still proves it exists; a channel the bot cannot see still
 * exists; what the panel knows (buyer, projects, reseller, supporter) comes along; with the
 * panel bot offline only the time and the panel's own data answer; one kind failing never
 * stops the others. Discord (the bus client's REST) and the panel's data are stubbed.
 * Run:  node scripts/idLookup.test.js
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
const BOT = "200000000000000002";
const OLDAPP = "200000000000000003";
const GUILD_MEMBER = "300000000000000001";
const GUILD_PREVIEW = "300000000000000002";
const GUILD_WIDGET = "300000000000000003";
const GUILD_HIDDEN = "300000000000000004";
const CHANNEL = "400000000000000001";
const CHANNEL_HIDDEN = "400000000000000002";
const BROKEN = "500000000000000001";

const users = {
    [USER]: {
        id: USER, username: "khach", discriminator: "0", global_name: "Khách Hàng", avatar: "a_abc", banner: "def", accent_color: 255,
        avatar_decoration_data: { asset: "a_deco" }, primary_guild: { identity_enabled: true, identity_guild_id: GUILD_MEMBER, tag: "ARNT", badge: "bdg" },
        public_flags: (1 << 6) | (1 << 9) | (1 << 22) | (1 << 20),
    },
    [BOT]: { id: BOT, username: "shopbot", discriminator: "1234", avatar: null, bot: true, public_flags: 1 << 16 },
};
const calls = [];
let online = true;
const client = {
    guilds: { cache: new Map([[GUILD_MEMBER, { name: "ArnTo Shop", iconURL: () => "https://cdn/icon.png", memberCount: 5321, features: ["COMMUNITY"], ownerId: "1" }]]) },
    rest: {
        get: async (route, opts = {}) => {
            calls.push({ route, auth: opts.auth });
            const [, kind, id, extra] = route.split("/");
            if (id === BROKEN && kind === "users") throw apiErr(500, 0, "Internal Server Error");
            if (kind === "users") {
                if (users[id]) return users[id];
                throw apiErr(404, 10013, "Unknown User");
            }
            if (kind === "guilds" && extra === "preview") {
                if (id === GUILD_PREVIEW) return { id, name: "Big Public", icon: "ic", approximate_member_count: 90000, approximate_presence_count: 12000, features: ["DISCOVERABLE"], description: "hi" };
                throw apiErr(404, 10004, "Unknown Guild");
            }
            if (kind === "guilds" && extra === "widget.json") {
                if (id === GUILD_WIDGET) return { id, name: "Widget Server", presence_count: 42, instant_invite: "https://discord.com/invite/x" };
                if (id === GUILD_HIDDEN) throw apiErr(403, 50004, "Widget Disabled");
                throw apiErr(404, 10004, "Unknown Guild");
            }
            if (kind === "channels") {
                if (id === CHANNEL) return { id, name: "general", type: 0, guild_id: GUILD_MEMBER, topic: "chat", nsfw: false };
                if (id === CHANNEL_HIDDEN) throw apiErr(403, 50001, "Missing Access");
                throw apiErr(404, 10003, "Unknown Channel");
            }
            throw new Error(`unexpected route ${route}`);
        },
    },
};
stub("services/discordBus", { discordClient: () => (online ? client : null) });

const appLookups = [];
stub("services/botTools", {
    lookupApp: async (id) => {
        appLookups.push(id);
        if (id === BOT) return { id, name: "Shop Bot", public: false, verified: false };
        if (id === OLDAPP) return { id, name: "Old Bot", public: true, verified: true };
        throw Object.assign(new Error("No Discord application has this ID"), { status: 404 });
    },
});

// ── The panel's data ─────────────────────────────────────────────────────────
stub("services/buyerService", {
    profile: async (id) => {
        if (id !== USER) throw Object.assign(new Error("No orders from this buyer"), { status: 404 });
        return { buyerId: id, tag: "khach", total: 12, completed: 10, pending: 1, cancelled: 1, rank: 34, history: [{ orderDate: 1764500000000 }] };
    },
});
stub("services/resellerService", { isReseller: (id) => id === USER });
stub("services/supporterService", {
    get: (id) => {
        if (id === USER) return { userId: id };
        throw Object.assign(new Error("Not a supporter"), { status: 404 });
    },
});
stub("db", {
    find: async () => [
        { _id: "p1", name: "Khach Music", buyerID: USER, type: "bot" },
        { _id: "p2", name: "Shop", buyerID: "999999999999999999", customer: { botUserId: BOT } },
        { _id: "p3", name: "Other", buyerID: "888888888888888888" },
    ],
});
// routes/tools.js serves the other tools too; not part of this.
stub("services/videoDownloader", {});
stub("services/fxRates", {});
stub("services/vietqrBanks", {});

const ids = require("../server/services/idLookup");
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
        return;
    }
    throw new Error(`expected HTTP ${status}`);
};

(async () => {
    console.log("Discord ID lookup");

    await test("snowflake: Discord's documented example", () => {
        assert.deepStrictEqual(ids.decode("175928847299117063"), { createdAt: 1462015105796, worker: 1, process: 0, increment: 7 });
        assert.strictEqual(new Date(1462015105796).toISOString(), "2016-04-30T11:18:25.796Z");
    });

    await test("not an ID → 400", async () => {
        await rejects(() => ids.lookup("12345"), 400, /17–20 digits/);
        await rejects(() => ids.lookup("abc"), 400);
        await rejects(() => ids.lookup("99999999999999999999"), 400, /future/);
    });

    await test("a user: names, pictures, server tag, badges, the spammer flag; no app lookup", async () => {
        appLookups.length = 0;
        const r = await ids.lookup(USER);
        const u = r.user;
        assert.strictEqual(u.globalName, "Khách Hàng");
        assert.strictEqual(u.discriminator, null);
        assert.match(u.avatarUrl, /avatars\/\d+\/a_abc\.gif\?size=256$/);
        assert.match(u.bannerUrl, /banners\/\d+\/def\.png\?size=1024$/);
        assert.strictEqual(u.accentColor, "#0000ff");
        assert.match(u.decorationUrl, /avatar-decoration-presets\/a_deco\.png/);
        assert.deepStrictEqual(u.serverTag.tag, "ARNT");
        assert.match(u.serverTag.badgeUrl, /guild-tag-badges\/300000000000000001\/bdg\.png/);
        assert.deepStrictEqual(u.badges, ["HypeSquad Bravery", "Early Supporter", "Active Developer"]);
        assert.strictEqual(u.spammer, true);
        assert.strictEqual(r.app, null);
        assert.deepStrictEqual(appLookups, [], "a person is not looked up as an application");
        assert.strictEqual(r.server, null);
        assert.strictEqual(r.channel, null);
        assert.deepStrictEqual(r.discord, { online: true, errors: [] });
    });

    await test("on this panel: buyer, projects (owner / its bot), reseller, supporter", async () => {
        const r = await ids.lookup(USER);
        assert.deepStrictEqual(r.panel.buyer, { tag: "khach", orders: 12, completed: 10, pending: 1, cancelled: 1, rank: 34, lastOrderAt: 1764500000000 });
        assert.deepStrictEqual(r.panel.projects, [{ id: "p1", name: "Khach Music", type: "bot", as: "owner" }]);
        assert.strictEqual(r.panel.reseller, true);
        assert.strictEqual(r.panel.supporter, true);
        const b = await ids.lookup(BOT);
        assert.deepStrictEqual(b.panel.projects, [{ id: "p2", name: "Shop", type: "bot", as: "bot" }]);
        assert.strictEqual(b.panel.buyer, null);
        assert.strictEqual(b.panel.supporter, false);
    });

    await test("a bot: legacy discriminator, default avatar, Verified Bot, its application", async () => {
        const r = await ids.lookup(BOT);
        assert.strictEqual(r.user.bot, true);
        assert.strictEqual(r.user.discriminator, "1234");
        assert.match(r.user.avatarUrl, /embed\/avatars\/4\.png$/, "1234 % 5 = 4");
        assert.deepStrictEqual(r.user.badges, ["Verified Bot"]);
        assert.strictEqual(r.app.name, "Shop Bot");
    });

    await test("an application ID that is no user (old bots have two IDs)", async () => {
        const r = await ids.lookup(OLDAPP);
        assert.strictEqual(r.user, null);
        assert.strictEqual(r.app.name, "Old Bot");
    });

    await test("servers: the bot's own, a preview, a widget, a hidden one", async () => {
        const m = await ids.lookup(GUILD_MEMBER);
        assert.deepStrictEqual({ name: m.server.name, members: m.server.members, via: m.server.via }, { name: "ArnTo Shop", members: 5321, via: "member" });
        const p = await ids.lookup(GUILD_PREVIEW);
        assert.deepStrictEqual({ name: p.server.name, online: p.server.online, via: p.server.via }, { name: "Big Public", online: 12000, via: "preview" });
        assert.match(p.server.iconUrl, /icons\/300000000000000002\/ic\.png/);
        calls.length = 0;
        const w = await ids.lookup(GUILD_WIDGET);
        assert.deepStrictEqual({ name: w.server.name, online: w.server.online, invite: w.server.invite }, { name: "Widget Server", online: 42, invite: "https://discord.com/invite/x" });
        assert.strictEqual(calls.find((c) => c.route.endsWith("widget.json")).auth, false, "the widget is public: no token sent");
        const h = await ids.lookup(GUILD_HIDDEN);
        assert.deepStrictEqual(h.server, { id: GUILD_HIDDEN, name: null, hidden: true, via: "widget" });
    });

    await test("channels: visible, and one the bot cannot see", async () => {
        const c = await ids.lookup(CHANNEL);
        assert.deepStrictEqual(c.channel, { id: CHANNEL, name: "general", type: "Text channel", guildId: GUILD_MEMBER, guildName: "ArnTo Shop", topic: "chat", nsfw: false });
        const h = await ids.lookup(CHANNEL_HIDDEN);
        assert.deepStrictEqual(h.channel, { id: CHANNEL_HIDDEN, hidden: true });
    });

    await test("Discord failing for one kind: noted, the others still answer", async () => {
        const r = await ids.lookup(BROKEN);
        assert.strictEqual(r.user, null);
        assert.deepStrictEqual(r.discord.errors, ["user: Internal Server Error"]);
        assert.strictEqual(r.server, null);
        assert.ok(r.snowflake.createdAt > 0);
    });

    await test("panel bot offline: the time and the panel's own data only", async () => {
        online = false;
        try {
            calls.length = 0;
            const r = await ids.lookup(USER);
            assert.strictEqual(r.discord.online, false);
            assert.strictEqual(r.user, null);
            assert.strictEqual(r.panel.buyer.orders, 12);
            assert.strictEqual(calls.length, 0);
        } finally {
            online = true;
        }
    });

    await test("staff (panel: false): Discord's part only — what the panel knows is the owner's", async () => {
        const r = await ids.lookup(USER, { panel: false });
        assert.strictEqual(r.panel, null);
        assert.strictEqual(r.user.username, "khach");
    });

    await test("route: GET /discord-id/:id — the panel part for the owner only", async () => {
        const app = express();
        // signedInAuth's stand-in: staff when x-test-as says so, else the owner.
        app.use("/api/tools", (req, res, next) => ((req.auth = req.headers["x-test-as"] ? { kind: "staff", staff: { userId: "953525563878948914" } } : { kind: "owner" }), next()), panel);
        const server = await new Promise((res) => {
            const s = app.listen(0, () => res(s));
        });
        const get = (p, staff = false) =>
            new Promise((resolve, reject) => {
                http.get({ port: server.address().port, path: p, headers: staff ? { "x-test-as": "staff" } : {} }, (res) => {
                    let b = "";
                    res.on("data", (c) => (b += c));
                    res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(b) }));
                }).on("error", reject);
            });
        const ok = await get(`/api/tools/discord-id/${USER}`);
        const asStaff = await get(`/api/tools/discord-id/${USER}`, true);
        const bad = await get("/api/tools/discord-id/123");
        server.close();
        assert.strictEqual(ok.status, 200);
        assert.strictEqual(ok.json.user.username, "khach");
        assert.deepStrictEqual(ok.json.panel.projects, [{ id: "p1", name: "Khach Music", type: "bot", as: "owner" }]);
        assert.strictEqual(asStaff.status, 200);
        assert.strictEqual(asStaff.json.user.username, "khach");
        assert.strictEqual(asStaff.json.panel, null);
        assert.ok(!JSON.stringify(asStaff.json).includes("Khach Music"));
        assert.strictEqual(bad.status, 400);
        assert.match(bad.json.error, /17–20 digits/);
    });

    console.log(failures ? `\n${failures} failed` : "\nall passed");
    process.exit(failures ? 1 : 0);
})();

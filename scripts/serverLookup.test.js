#!/usr/bin/env node
/**
 * Checks for Tools → Server lookup (server/services/serverLookup.js + routes/tools.js):
 * the forms people paste (an ID, discord.gg / discord.com/invite links, a channel link, a
 * Discovery page, a bare invite or vanity code) and what is refused; a server the panel's
 * bot is in gives everything, its owner and where the panel uses it; a discoverable one
 * its preview; an open widget its online count and voice channels, and the widget's invite
 * is followed for boosts and members; a closed widget still proves the server exists;
 * "Unknown Guild" proves none does; a pasted invite works for a private server (vanity,
 * inviter, expiry), an expired one or a group-DM invite is refused; with the panel's bot
 * offline the widget and invites still answer; a rate limit is said. Discord (fetch + the
 * bus client's REST) and the panel's data are stubbed.
 * Run:  node scripts/serverLookup.test.js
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
const OWNER = "200000000000000001";
const MEMBER = "300000000000000001"; // the panel's bot is in it; widget off
const PUBLIC = "300000000000000002"; // discoverable; widget off
const WIDGET = "300000000000000003"; // widget on, with an invite
const PRIVATE = "300000000000000004"; // nothing open
const RATE = "300000000000000005";
const NONE = "300000000000000009";
const BUS_CHANNEL = "400000000000000001";

const invites = {
    shopvip: { code: "shopvip", guild: { id: MEMBER, name: "ArnTo Shop", icon: "ic", banner: "bn", description: "Shop", features: ["VANITY_URL", "COMMUNITY"], verification_level: 2, nsfw_level: 0, vanity_url_code: "shopvip", premium_subscription_count: 14 }, channel: { id: "1", name: "welcome", type: 0 }, approximate_member_count: 5321, approximate_presence_count: 800, expires_at: null },
    wdgt123: { code: "wdgt123", guild: { id: WIDGET, name: "Widget Club", icon: null, banner: null, features: [], verification_level: 1, nsfw_level: 0, premium_subscription_count: 3 }, channel: { id: "2", name: "general", type: 0 }, inviter: { id: "700000000000000001", username: "inviter", global_name: "Inviter", avatar: null }, approximate_member_count: 120, approximate_presence_count: 30, expires_at: "2026-12-20T10:00:00+00:00" },
    privX: { code: "privX", guild: { id: PRIVATE, name: "Secret Base", icon: "s1", banner: null, features: [], verification_level: 4, nsfw_level: 3, premium_subscription_count: 0 }, channel: { id: "3", name: "rules", type: 0 }, approximate_member_count: 12, approximate_presence_count: 4, expires_at: "2026-12-16T00:00:00+00:00" },
    groupdm: { code: "groupdm", type: 1, channel: { id: "4", name: "friends", type: 3 } },
};

const { Response } = globalThis;
const fetched = [];
global.fetch = async (u) => {
    const url = new URL(String(u));
    fetched.push(url.pathname);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    let m = /^\/api\/v10\/invites\/([^/]+)$/.exec(url.pathname);
    if (m) {
        assert.strictEqual(url.searchParams.get("with_counts"), "true");
        if (m[1] === "ratelimited") return json(429, { message: "You are being rate limited.", retry_after: 4.2 });
        return invites[m[1]] ? json(200, invites[m[1]]) : json(404, { message: "Unknown Invite", code: 10006 });
    }
    m = /^\/api\/v10\/guilds\/(\d+)\/widget\.json$/.exec(url.pathname);
    if (m) {
        if (m[1] === RATE) return json(429, { message: "You are being rate limited.", retry_after: 1 });
        if (m[1] === WIDGET)
            return json(200, { id: WIDGET, name: "Widget Club", instant_invite: "https://discord.com/invite/wdgt123", presence_count: 31, channels: [{ id: "9", name: "Music", position: 2 }, { id: "8", name: "Lounge", position: 1 }], members: [] });
        if ([MEMBER, PUBLIC, PRIVATE].includes(m[1])) return json(403, { message: "Widget Disabled", code: 50004 });
        return json(404, { message: "Unknown Guild", code: 10004 });
    }
    throw new Error(`unexpected fetch ${u}`);
};

const restCalls = [];
let online = true;
const client = {
    guilds: { cache: new Map([[MEMBER, { name: "ArnTo Shop", memberCount: 5300, joinedTimestamp: 1700000000000 }]]) },
    channels: { cache: new Map([[BUS_CHANNEL, { guildId: MEMBER, name: "api" }]]) },
    rest: {
        get: async (route, opts = {}) => {
            restCalls.push(route);
            const [, kind, id, extra] = route.split("/");
            if (kind === "guilds" && !extra) {
                assert.strictEqual(opts.query?.get("with_counts"), "true");
                if (id === MEMBER)
                    return {
                        id, name: "ArnTo Shop", icon: "a_ic", banner: "bn", splash: null, description: "The shop", features: ["COMMUNITY", "NEWS", "VANITY_URL"],
                        approximate_member_count: 5321, approximate_presence_count: 812, premium_subscription_count: 15, premium_tier: 3, verification_level: 2, nsfw_level: 0,
                        explicit_content_filter: 2, mfa_level: 1, preferred_locale: "vi", vanity_url_code: "shopvip", owner_id: OWNER,
                        roles: [{}, {}, {}], emojis: [{ id: "e1", name: "pog", animated: true }, { id: "e2", name: "ok" }], stickers: [{}],
                    };
                throw apiErr(403, 50001, "Missing Access");
            }
            if (kind === "guilds" && extra === "channels") return [{ type: 4 }, { type: 0 }, { type: 0 }, { type: 2 }];
            if (kind === "guilds" && extra === "preview") {
                if (id === PUBLIC) return { id, name: "Big Public", icon: "pi", splash: "sp", description: "Open to all", features: ["DISCOVERABLE", "COMMUNITY"], approximate_member_count: 90000, approximate_presence_count: 12000, emojis: [{ id: "e3", name: "wave" }], stickers: [] };
                throw apiErr(404, 10004, "Unknown Guild");
            }
            if (kind === "users" && id === OWNER) return { id, username: "khai", discriminator: "0", global_name: "Khai", avatar: null, public_flags: 0 };
            throw new Error(`unexpected route ${route}`);
        },
    },
};
stub("services/discordBus", { discordClient: () => (online ? client : null) });
stub("services/botTools", { lookupApp: async () => null });
stub("services/buyerService", { profile: async () => ({}) });
stub("services/resellerService", { isReseller: () => false });
stub("services/supporterService", { get: () => null });
stub("services/staffService", { getSettings: () => ({ guildId: MEMBER }) });
stub("services/webhookMessages", { listedWebhook: () => null });
stub("db", {
    find: async () => [
        { _id: "p1", name: "Khach Music", customer: { channels: { log: { guildId: MEMBER, webhookId: "1" }, backup: { guildId: MEMBER } } } },
        { _id: "p2", name: "Other", customer: { channels: { log: { guildId: "300000000000000099" } } } },
    ],
});
process.env.PANEL_BUS_CHANNEL_ID = BUS_CHANNEL;
// routes/tools.js serves the other tools too; not part of this.
stub("services/videoDownloader", {});
stub("services/fxRates", {});
stub("services/vietqrBanks", {});

const sl = require("../server/services/serverLookup");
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
    console.log("Server lookup");

    await test("the forms people paste", () => {
        assert.deepStrictEqual(sl.parseInput(MEMBER), { id: MEMBER });
        assert.deepStrictEqual(sl.parseInput(` <${MEMBER}> `), { id: MEMBER });
        assert.deepStrictEqual(sl.parseInput("https://discord.gg/shopvip"), { code: "shopvip" });
        assert.deepStrictEqual(sl.parseInput("discord.gg/shopvip"), { code: "shopvip" });
        assert.deepStrictEqual(sl.parseInput("https://discord.com/invite/shopvip?event=1"), { code: "shopvip" });
        assert.deepStrictEqual(sl.parseInput("https://discordapp.com/invite/shopvip/"), { code: "shopvip" });
        assert.deepStrictEqual(sl.parseInput(`https://discord.com/channels/${MEMBER}/400000000000000001/500000000000000001`), { id: MEMBER });
        assert.deepStrictEqual(sl.parseInput(`https://discord.com/servers/big-public-${PUBLIC}`), { id: PUBLIC });
        assert.deepStrictEqual(sl.parseInput("shopvip"), { code: "shopvip" });
    });

    await test("what is not a server is refused", async () => {
        await rejects(() => sl.lookup("https://evil.example/invite/abc"), 400, /Not a Discord link/);
        await rejects(() => sl.lookup("https://discord.com/channels/@me/400000000000000001"), 400, /DM/);
        await rejects(() => sl.lookup("https://discord.com/users/200000000000000001"), 400);
        await rejects(() => sl.lookup("hello world"), 400);
        await rejects(() => sl.lookup(""), 400);
        await rejects(() => sl.lookup("12345"), 400);
    });

    await test("a server the panel's bot is in: everything, its owner, where the panel uses it", async () => {
        restCalls.length = 0;
        const r = await sl.lookup(MEMBER);
        assert.strictEqual(r.exists, true);
        assert.deepStrictEqual(r.via, { member: true, preview: false, widget: "off", invite: null });
        const s = r.server;
        assert.strictEqual(s.name, "ArnTo Shop");
        assert.strictEqual(s.iconUrl, `https://cdn.discordapp.com/icons/${MEMBER}/a_ic.gif?size=256`);
        assert.strictEqual(s.members, 5321);
        assert.strictEqual(s.boosts, 15);
        assert.strictEqual(s.tier, 3);
        assert.strictEqual(s.verification, "Medium — on Discord 5+ minutes");
        assert.strictEqual(s.contentFilter, "All members");
        assert.strictEqual(s.mfa, true);
        assert.deepStrictEqual([s.roles, s.channels, s.emojis, s.stickers], [3, 3, 2, 1]);
        assert.deepStrictEqual(s.emojiSample[0], { name: "pog", url: "https://cdn.discordapp.com/emojis/e1.gif?size=48" });
        assert.strictEqual(s.botJoinedAt, 1700000000000);
        assert.strictEqual(r.owner.username, "khai");
        assert.ok(!restCalls.some((c) => c.endsWith("/preview")), "no preview needed for a member");
        assert.deepStrictEqual(r.panel.map((p) => p.where), ["Staff server", "Discord bus", "Customer channels"]);
        assert.match(r.panel[2].detail, /1 project: Khach Music$/);
    });

    await test("staff (panel: false): where the panel uses the server is left out", async () => {
        const r = await sl.lookup(MEMBER, { panel: false });
        assert.strictEqual(r.panel, null);
        assert.ok(r.server?.name);
        assert.ok(!JSON.stringify(r).includes("Khach Music"));
    });

    await test("a discoverable server: its preview", async () => {
        const r = await sl.lookup(PUBLIC);
        assert.deepStrictEqual(r.via, { member: false, preview: true, widget: "off", invite: null });
        assert.strictEqual(r.server.name, "Big Public");
        assert.deepStrictEqual([r.server.members, r.server.online, r.server.emojis], [90000, 12000, 1]);
        assert.strictEqual(r.owner, null);
        assert.deepStrictEqual(r.panel, []);
    });

    await test("an open widget, and its invite followed for members and boosts", async () => {
        const r = await sl.lookup(WIDGET);
        assert.deepStrictEqual(r.via, { member: false, preview: false, widget: "open", invite: "widget" });
        assert.deepStrictEqual(r.widget, { online: 31, invite: "https://discord.com/invite/wdgt123", voiceChannels: ["Lounge", "Music"] });
        assert.deepStrictEqual([r.server.name, r.server.members, r.server.online, r.server.boosts, r.server.tier], ["Widget Club", 120, 30, 3, 1]);
        assert.strictEqual(r.invite.inviter.username, "inviter");
        assert.strictEqual(r.invite.expiresAt, Date.parse("2026-12-20T10:00:00+00:00"));
        assert.strictEqual(r.invite.vanity, false);
    });

    await test("everything closed: the server exists, nothing more; Unknown Guild: no server", async () => {
        const hidden = await sl.lookup(PRIVATE);
        assert.strictEqual(hidden.exists, true);
        assert.strictEqual(hidden.server.name, null);
        assert.deepStrictEqual(hidden.via, { member: false, preview: false, widget: "off", invite: null });
        const none = await sl.lookup(NONE);
        assert.strictEqual(none.exists, false);
        assert.strictEqual(none.server, null);
    });

    await test("a pasted invite opens a private server", async () => {
        const r = await sl.lookup("https://discord.gg/privX");
        assert.strictEqual(r.id, PRIVATE);
        assert.deepStrictEqual(r.via, { member: false, preview: false, widget: "off", invite: "pasted" });
        assert.deepStrictEqual([r.server.name, r.server.members, r.server.verification, r.server.nsfw], ["Secret Base", 12, "Highest — verified phone", "Age-restricted"]);
        assert.strictEqual(r.invite.channel.name, "rules");
        assert.strictEqual(r.invite.inviter, null);
    });

    await test("a vanity invite is marked; a member server's data wins over the invite's", async () => {
        const r = await sl.lookup("shopvip");
        assert.strictEqual(r.invite.vanity, true);
        assert.strictEqual(r.invite.expiresAt, null);
        assert.strictEqual(r.server.boosts, 15, "the member read is newer than the invite's count");
    });

    await test("an expired invite and a group-DM invite are refused", async () => {
        await rejects(() => sl.lookup("discord.gg/gone123"), 404, /expired/);
        await rejects(() => sl.lookup("discord.gg/groupdm"), 400, /not for a server/);
    });

    await test("the panel's bot offline: the widget and invites still answer", async () => {
        online = false;
        try {
            const r = await sl.lookup(WIDGET);
            assert.strictEqual(r.discord.online, false);
            assert.deepStrictEqual([r.server.name, r.server.members], ["Widget Club", 120]);
            const m = await sl.lookup(MEMBER);
            assert.deepStrictEqual(m.via, { member: false, preview: false, widget: "off", invite: null });
            assert.strictEqual(m.exists, true);
        } finally {
            online = true;
        }
    });

    await test("rate limited: said, with the wait", async () => {
        await rejects(() => sl.lookup("discord.gg/ratelimited"), 429, /try again in 5s/);
        await rejects(() => sl.lookup(RATE), 429, /try again in 1s/);
    });

    await test("route: POST /api/tools/server/lookup", async () => {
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
                    { port: server.address().port, path: "/api/tools/server/lookup", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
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
            const bad = await post({ q: "hello world" });
            assert.strictEqual(bad.status, 400);
            const ok = await post({ q: "discord.gg/privX" });
            assert.strictEqual(ok.status, 200);
            assert.strictEqual(ok.body.server.name, "Secret Base");
            const gone = await post({ q: "discord.gg/gone123" });
            assert.strictEqual(gone.status, 404);
        } finally {
            server.close();
        }
    });

    console.log(failures ? `\n${failures} failed` : "\nall passed");
    process.exit(failures ? 1 : 0);
})();

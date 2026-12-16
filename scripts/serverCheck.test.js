#!/usr/bin/env node
/**
 * Checks for Server Check (server/services/serverCheckService.js + routes/serverCheck.js):
 * the owner's settings (secret sealed, never sent back), the first project key owning the
 * bot routes, who may check (staff + active supporters) and unlink (staff), the signed
 * link (for one person, back to the ticket channel, expires, tamper-proof), the callback
 * (wrong account refused and revoked, scopes checked, token sealed), owned servers only
 * (paged, largest first, a 30 s reuse), token refresh with the new refresh token kept, a
 * grant the person removed on Discord, unlink revoking at Discord, a link ending by itself
 * after 7 days (hourly sweep, or at the next check; linking again starts over) — and the three routers:
 * Vietnamese errors for the bot and the person linking, English on the page, settings
 * hidden from staff. Discord, the Staff and Supporters lists and the panel log are stubbed.
 * Run:  node scripts/serverCheck.test.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");
const express = require("express");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "server-check-test-"));
process.env.SHARED_DB_PATH = path.join(TMP, "shared.sqlite");
process.env.JWT_SECRET = "test-secret-for-server-check";

const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, "..", "server", rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

// ── People ───────────────────────────────────────────────────────────────────
const LAN = "953525563878948914"; // staff
const HUY = "612880338590498816"; // active supporter
const NOBODY = "700000000000000001";
const KHACH = "800000000000000002"; // the person being checked
const OTHER = "800000000000000003"; // someone else who opens the link
const GUILD = "1103736775815471257";
const CHANNEL = "1400000000000000001";

stub("services/staffService", { getStaff: (id) => (id === LAN ? { userId: LAN, userTag: "lan" } : null) });
stub("services/supporterService", {
    get: (id) => {
        if (id === HUY) return { userId: HUY, active: true };
        throw Object.assign(new Error("This user is not a supporter"), { status: 404 });
    },
});
const logged = [];
stub("services/panelLog", { add: (kind, text) => logged.push({ kind, text }) });
const bots = { "bot-check": { _id: "bot-check", name: "ArnTo-assistant" } };
stub("db", { findOne: async (m, q) => (m === "bots" ? bots[q._id] || null : null) });

// ── Discord stub ─────────────────────────────────────────────────────────────
const CLIENT_ID = "1300000000000000001";
const SECRET = "the-client-secret";
const REDIRECT = "https://arnto-link.vercel.app/callback";

const fail = (status, data) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
const discord = {
    codes: new Map(), // code → userId
    used: new Set(),
    access: new Map(), // access token → userId
    refresh: new Map(), // refresh token → userId (live ones)
    revoked: [],
    guilds: new Map(), // userId → [partial guild]
    scope: "identify guilds",
    calls: { guilds: 0, token: 0 },
    down: false,
    // Discord gives 7 days, the same as a link lives — a day here so refreshing
    // can be tested inside the week.
    expiresIn: 86400,
};
let issued = 0;
const issue = (userId) => {
    issued++;
    const access = `access${issued}`;
    const refresh = `refresh${issued}`;
    discord.access.set(access, userId);
    discord.refresh.set(refresh, userId);
    return { access_token: access, refresh_token: refresh, expires_in: discord.expiresIn, scope: discord.scope, token_type: "Bearer" };
};
const codeFor = (userId) => {
    const code = `code${++issued}`;
    discord.codes.set(code, userId);
    return code;
};

const axios = require("axios");
axios.post = async (url, body, opts) => {
    const p = new URLSearchParams(body);
    assert.strictEqual(opts.auth.username, CLIENT_ID);
    if (opts.auth.password !== SECRET) throw fail(401, { error: "invalid_client" });
    if (url.endsWith("/oauth2/token/revoke")) {
        discord.revoked.push(p.get("token"));
        discord.refresh.delete(p.get("token"));
        return { data: {} };
    }
    assert.ok(url.endsWith("/oauth2/token"), url);
    discord.calls.token++;
    if (p.get("grant_type") === "authorization_code") {
        assert.strictEqual(p.get("redirect_uri"), REDIRECT);
        const code = p.get("code");
        if (!discord.codes.has(code) || discord.used.has(code)) throw fail(400, { error: "invalid_grant" });
        discord.used.add(code);
        return { data: issue(discord.codes.get(code)) };
    }
    assert.strictEqual(p.get("grant_type"), "refresh_token");
    const who = discord.refresh.get(p.get("refresh_token"));
    if (!who) throw fail(400, { error: "invalid_grant" });
    discord.refresh.delete(p.get("refresh_token")); // Discord rotates it
    return { data: issue(who) };
};
axios.get = async (url, opts) => {
    if (discord.down) throw fail(500, { message: "down" });
    const who = discord.access.get(opts.headers.Authorization.replace("Bearer ", ""));
    if (!who) throw fail(401, { message: "401: Unauthorized" });
    const u = new URL(url);
    if (u.pathname.endsWith("/users/@me")) return { data: { id: who, username: who === KHACH ? "khach" : "other", discriminator: "0", avatar: "av" } };
    assert.ok(u.pathname.endsWith("/users/@me/guilds"), url);
    assert.strictEqual(u.searchParams.get("with_counts"), "true");
    discord.calls.guilds++;
    const all = discord.guilds.get(who) || [];
    const after = u.searchParams.get("after");
    const start = after ? all.findIndex((g) => g.id === after) + 1 : 0;
    return { data: all.slice(start, start + Number(u.searchParams.get("limit"))) };
};

const sc = require("../server/services/serverCheckService");
const sharedStore = require("../server/services/sharedStore");
const routes = require("../server/routes/serverCheck");

let failures = 0;
const test = async (name, fn) => {
    try {
        await fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures++;
        console.log(`  ✗ ${name}\n      ${err.stack}`);
    }
};
const rejects = async (p, status, viPart) => {
    try {
        await p;
    } catch (err) {
        assert.strictEqual(err.status, status, `${err.status} ${err.message}`);
        if (viPart) assert.ok(String(err.vi).includes(viPart), err.vi);
        return err;
    }
    assert.fail(`expected HTTP ${status}`);
};
const stateOf = (linkUrl) => new URL(linkUrl).searchParams.get("state");
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;

// 203 servers: two pages; owned ones scattered over both.
const guildList = [];
for (let i = 0; i < 203; i++) {
    const id = String(1200000000000000000n + BigInt(i) * 4194304n);
    guildList.push({ id, name: `g${i}`, icon: null, owner: i === 5 || i === 150 || i === 201, approximate_member_count: i * 10 });
}
discord.guilds.set(KHACH, guildList);

(async () => {
    console.log("Server Check");

    await test("settings: the secret is sealed and never sent back; only https redirects", () => {
        assert.strictEqual(sc.getSettings().configured, false);
        assert.throws(() => sc.setSettings({ clientId: "abc" }), /numeric ID/);
        assert.throws(() => sc.setSettings({ redirectUri: "http://x.vn/callback" }), /https/);
        const s = sc.setSettings({ clientId: CLIENT_ID, clientSecret: SECRET, redirectUri: REDIRECT });
        assert.deepStrictEqual(s, { clientId: CLIENT_ID, hasSecret: true, redirectUri: REDIRECT, owner: null, configured: true });
        const raw = sharedStore.raw().prepare("SELECT value FROM kv WHERE name = '__serverCheck.settings'").get().value;
        assert.ok(!raw.includes(SECRET));
        assert.strictEqual(sc.setSettings({ clientSecret: "" }).hasSecret, true); // empty keeps it
    });

    await test("the first project key owns the bot routes; others and the shared key are refused", () => {
        assert.throws(() => sc.claim(undefined), (e) => e.status === 403 && /API key/.test(e.vi));
        sc.claim("bot-check");
        sc.claim("bot-check");
        assert.throws(() => sc.claim("bot-shop"), (e) => e.status === 403 && /Project khác/.test(e.vi));
        sc.releaseOwner();
        sc.claim("bot-shop");
        sc.releaseOwner();
        sc.claim("bot-check");
        assert.strictEqual(sc.getSettings().owner, "bot-check");
    });

    await test("staff and active supporters may check; nobody else", async () => {
        assert.strictEqual(sc.roleOf(LAN), "staff");
        assert.strictEqual(sc.roleOf(HUY), "supporter");
        assert.strictEqual(sc.roleOf(NOBODY), null);
        await rejects(sc.check({ actorId: NOBODY, userId: KHACH }), 403, "Chỉ staff và supporter");
        const r = await sc.check({ actorId: HUY, userId: KHACH, userName: "khach", guildId: GUILD, channelId: CHANNEL });
        assert.strictEqual(r.linked, false);
        await rejects(sc.check({ actorId: LAN, userId: "nope" }), 400, "không hợp lệ");
    });

    let link;
    await test("not linked: a link for that person, identify + guilds, back to the channel", async () => {
        const r = await sc.check({ actorId: LAN, userId: KHACH, userName: "khach", guildId: GUILD, channelId: CHANNEL });
        assert.deepStrictEqual(Object.keys(r).sort(), ["linkUrl", "linked", "revoked"]);
        assert.strictEqual(r.revoked, false);
        const u = new URL(r.linkUrl);
        assert.strictEqual(u.origin + u.pathname, "https://discord.com/oauth2/authorize");
        assert.strictEqual(u.searchParams.get("client_id"), CLIENT_ID);
        assert.strictEqual(u.searchParams.get("redirect_uri"), REDIRECT);
        assert.strictEqual(u.searchParams.get("scope"), "identify guilds");
        const st = sc._readState(u.searchParams.get("state"));
        assert.strictEqual(st.u, KHACH);
        assert.strictEqual(st.g, GUILD);
        assert.strictEqual(st.c, CHANNEL);
        link = r.linkUrl;
    });

    await test("a tampered or expired link is refused", async () => {
        const st = stateOf(link);
        const [body, sig] = st.split(".");
        const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url")), u: OTHER })).toString("base64url");
        await rejects(sc.callback({ code: codeFor(OTHER), state: `${forged}.${sig}` }), 400, "không hợp lệ");
        shift = sc.LINK_TTL_MS + 1000;
        await rejects(sc.callback({ code: codeFor(KHACH), state: st }), 410, "hết hạn");
        shift = 0;
    });

    await test("someone else's account on the link: refused, its token revoked, nothing kept", async () => {
        const before = discord.revoked.length;
        const err = await rejects(sc.callback({ code: codeFor(OTHER), state: stateOf(link) }), 403, "@khach");
        assert.ok(/another Discord account/.test(err.message));
        assert.strictEqual(discord.revoked.length, before + 1);
        assert.strictEqual(sc.list().length, 0);
    });

    await test("missing scopes are refused and revoked", async () => {
        discord.scope = "identify";
        const before = discord.revoked.length;
        await rejects(sc.callback({ code: codeFor(KHACH), state: stateOf(link) }), 400, "đủ quyền");
        assert.strictEqual(discord.revoked.length, before + 1);
        discord.scope = "identify guilds";
    });

    let firstCode;
    await test("the right person links: back to the ticket channel, token sealed", async () => {
        firstCode = codeFor(KHACH);
        const r = await sc.callback({ code: firstCode, state: stateOf(link) });
        assert.deepStrictEqual(r, { redirect: `https://discord.com/channels/${GUILD}/${CHANNEL}` });
        const row = sharedStore.raw().prepare("SELECT * FROM server_links WHERE user_id = ?").get(KHACH);
        assert.ok(row.token && !/access|refresh/.test(row.token), "token stored sealed");
        assert.strictEqual(row.linked_in, `${GUILD}/${CHANNEL}`);
        assert.ok(logged.some((l) => /khach .* linked their account/.test(l.text)));
        // The one-time code cannot be used twice.
        await rejects(sc.callback({ code: firstCode, state: stateOf(link) }), 400, "đã dùng");
    });

    await test("a link made in a DM goes back to the DM", async () => {
        const st = sc._makeState({ userId: KHACH, userName: "khach", guildId: null, channelId: CHANNEL });
        const r = await sc.callback({ code: codeFor(KHACH), state: st });
        assert.strictEqual(r.redirect, `https://discord.com/channels/@me/${CHANNEL}`);
        // Linking again revoked the earlier grant.
        assert.ok(discord.revoked.length >= 1);
    });

    await test("check: owned servers only, over both pages, largest first", async () => {
        discord.calls.guilds = 0;
        const r = await sc.check({ actorId: HUY, userId: KHACH, userName: "khach", guildId: GUILD, channelId: CHANNEL });
        assert.strictEqual(r.linked, true);
        assert.deepStrictEqual(r.user, { id: KHACH, tag: "khach" });
        assert.deepStrictEqual(r.guilds.map((g) => g.name), ["g201", "g150", "g5"]);
        assert.strictEqual(r.guilds[0].members, 2010);
        assert.ok(r.guilds[0].createdAt > Date.UTC(2015, 0, 1));
        assert.strictEqual(discord.calls.guilds, 2);
        // A second check within 30 s reuses the answer.
        await sc.check({ actorId: LAN, userId: KHACH });
        assert.strictEqual(discord.calls.guilds, 2);
        shift = 31_000;
        await sc.check({ actorId: LAN, userId: KHACH });
        assert.strictEqual(discord.calls.guilds, 4);
        shift = 0;
    });

    await test("an access token about to end is refreshed and the new refresh token kept", async () => {
        const before = discord.calls.token;
        shift = 86400 * 1000; // a day later
        const r = await sc.check({ actorId: LAN, userId: KHACH });
        assert.strictEqual(r.linked, true);
        assert.strictEqual(discord.calls.token, before + 1);
        shift = 2 * 86400 * 1000; // the rotated refresh token must work again
        assert.strictEqual((await sc.check({ actorId: LAN, userId: KHACH })).linked, true);
        assert.strictEqual(discord.calls.token, before + 2);
        shift = 0;
    });

    await test("Discord down: an error, the link stays", async () => {
        discord.down = true;
        await rejects(sc.recheck(KHACH), 502, "Không hỏi được Discord");
        discord.down = false;
        assert.strictEqual(sc.list()[0].status, "linked");
    });

    await test("the person removed the app: marked revoked, the link shown again", async () => {
        discord.refresh.clear();
        discord.access.clear();
        shift = 4 * 86400 * 1000; // past the access token, inside the week
        const r = await sc.check({ actorId: LAN, userId: KHACH, userName: "khach", channelId: CHANNEL });
        assert.strictEqual(r.linked, false);
        assert.strictEqual(r.revoked, true);
        assert.ok(r.linkUrl.startsWith("https://discord.com/oauth2/authorize"));
        const l = sc.list()[0];
        assert.strictEqual(l.status, "revoked");
        assert.strictEqual(l.guilds, null);
        assert.ok(logged.some((x) => /removed the app's access/.test(x.text)));
        await rejects(sc.recheck(KHACH), 409);
        shift = 0;
    });

    await test("unlink: supporters may not, staff may; Discord revokes; the row goes", async () => {
        const r = await sc.check({ actorId: LAN, userId: KHACH, userName: "khach", channelId: CHANNEL });
        await sc.callback({ code: codeFor(KHACH), state: stateOf(r.linkUrl) });
        await rejects(sc.unlinkFromBot({ actorId: HUY, userId: KHACH }), 403, "Chỉ staff");
        const before = discord.revoked.length;
        await sc.unlinkFromBot({ actorId: LAN, actorTag: "lan", userId: KHACH });
        assert.strictEqual(discord.revoked.length, before + 1);
        assert.strictEqual(sc.list().length, 0);
        assert.ok(logged.some((x) => /lan \(953525563878948914\) on Discord unlinked khach/.test(x.text)));
        await rejects(sc.unlinkFromBot({ actorId: LAN, userId: KHACH }), 404, "chưa liên kết");
    });

    // Also links again while already linked (the bot only posts a link to someone not linked).
    const linkNow = async () => {
        const state = sc._makeState({ userId: KHACH, userName: "khach", guildId: GUILD, channelId: CHANNEL });
        await sc.callback({ code: codeFor(KHACH), state });
        return sharedStore.raw().prepare("SELECT linked_at FROM server_links WHERE user_id = ?").get(KHACH).linked_at;
    };
    const DAY = 86400 * 1000;

    await test("a link lives 7 days: the page and the bot see when it ends", async () => {
        assert.strictEqual(sc.KEEP_MS, 7 * DAY);
        const at = await linkNow();
        assert.strictEqual(sc.list()[0].expiresAt, at + 7 * DAY);
        shift = 6 * DAY;
        const r = await sc.check({ actorId: LAN, userId: KHACH });
        assert.strictEqual(r.linked, true);
        assert.strictEqual(r.expiresAt, at + 7 * DAY);
        assert.strictEqual(await sc.sweep(), 0);
        shift = 0;
    });

    await test("the hourly sweep ends a link after 7 days: revoked at Discord, the row goes, logged", async () => {
        const before = discord.revoked.length;
        shift = 7 * DAY + 1000;
        assert.strictEqual(await sc.sweep(), 1);
        assert.strictEqual(discord.revoked.length, before + 1);
        assert.strictEqual(sc.list().length, 0);
        assert.ok(logged.some((x) => /khach \(800000000000000002\) unlinked automatically — links are kept 7 days/.test(x.text)));
        assert.strictEqual(await sc.sweep(), 0);
        shift = 0;
    });

    await test("a check past the week ends the link on the spot and posts a new link", async () => {
        await linkNow();
        const before = discord.revoked.length;
        shift = 7 * DAY;
        const r = await sc.check({ actorId: LAN, userId: KHACH, userName: "khach", channelId: CHANNEL });
        assert.strictEqual(r.linked, false);
        assert.strictEqual(r.revoked, false);
        assert.ok(r.linkUrl.startsWith("https://discord.com/oauth2/authorize"));
        assert.strictEqual(discord.revoked.length, before + 1);
        assert.strictEqual(sc.list().length, 0);
        shift = 0;
    });

    await test("the page's Check on an overdue link: ended, 410", async () => {
        await linkNow();
        shift = 8 * DAY;
        const err = await rejects(sc.recheck(KHACH), 410);
        assert.match(err.message, /kept 7 days/);
        assert.strictEqual(sc.list().length, 0);
        shift = 0;
    });

    await test("an access-removed link is swept too; linking again starts a new week", async () => {
        await linkNow();
        discord.refresh.clear();
        discord.access.clear();
        shift = 2 * DAY;
        assert.strictEqual((await sc.check({ actorId: LAN, userId: KHACH })).revoked, true);
        shift = 7 * DAY + 1000;
        assert.strictEqual(await sc.sweep(), 1); // no token left to revoke, the row still goes
        assert.strictEqual(sc.list().length, 0);
        // Linked on day 0, again on day 5: the sweep on day 8 keeps the new link.
        shift = 0;
        await linkNow();
        shift = 5 * DAY;
        const again = await linkNow();
        shift = 8 * DAY;
        assert.strictEqual(await sc.sweep(), 0);
        assert.strictEqual(sc.list()[0].status, "linked");
        assert.strictEqual(sc.list()[0].expiresAt, again + 7 * DAY);
        shift = 0;
        await sc.unlink(KHACH, "test");
    });

    // ── Routes ───────────────────────────────────────────────────────────────
    const app = express();
    app.use(express.json());
    app.use("/api/external/server-check", (req, res, next) => ((req.apiCaller = { botId: req.headers["x-bot"] }), next()), routes.external);
    app.use("/api/public/server-check", routes.public);
    app.use("/api/server-check", (req, res, next) => ((req.auth = req.headers["x-staff"] ? { kind: "staff", staff: { userId: LAN, userTag: "lan" } } : { kind: "owner" }), next()), routes.panel);
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const req = async (method, url, body, headers = {}) => {
        const res = await fetch(base + url, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json() };
    };

    try {
        await test("external: another project's key gets a Vietnamese 403", async () => {
            const r = await req("POST", "/api/external/server-check/check", { actorId: LAN, userId: KHACH }, { "x-bot": "bot-shop" });
            assert.strictEqual(r.status, 403);
            assert.ok(/Project khác/.test(r.body.error));
        });

        let linkUrl;
        await test("external: check and unlink answer the bot in Vietnamese", async () => {
            const r = await req("POST", "/api/external/server-check/check", { actorId: LAN, userId: KHACH, userName: "khach", guildId: GUILD, channelId: CHANNEL }, { "x-bot": "bot-check" });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.body.linked, false);
            linkUrl = r.body.linkUrl;
            const no = await req("POST", "/api/external/server-check/unlink", { actorId: HUY, userId: KHACH }, { "x-bot": "bot-check" });
            assert.strictEqual(no.status, 403);
            assert.strictEqual(no.body.error, "Chỉ staff mới huỷ liên kết được.");
        });

        await test("public callback: a redirect, or the sentence the person reads", async () => {
            const bad = await req("POST", "/api/public/server-check/callback", { code: codeFor(OTHER), state: stateOf(linkUrl) });
            assert.strictEqual(bad.status, 403);
            assert.ok(bad.body.message.startsWith("Link này dành cho @khach"));
            const ok = await req("POST", "/api/public/server-check/callback", { code: codeFor(KHACH), state: stateOf(linkUrl) });
            assert.strictEqual(ok.status, 200);
            assert.strictEqual(ok.body.redirect, `https://discord.com/channels/${GUILD}/${CHANNEL}`);
        });

        await test("page: staff see the list but not the settings; the owner sees both", async () => {
            const staff = await req("GET", "/api/server-check", null, { "x-staff": "1" });
            assert.deepStrictEqual(staff.body.settings, { configured: true });
            assert.strictEqual(staff.body.ownerName, undefined);
            assert.strictEqual(staff.body.links.length, 1);
            assert.ok(!JSON.stringify(staff.body).includes("token"));
            const owner = await req("GET", "/api/server-check");
            assert.strictEqual(owner.body.settings.clientId, CLIENT_ID);
            assert.strictEqual(owner.body.ownerName, "ArnTo-assistant");
            assert.strictEqual((await req("PUT", "/api/server-check/settings", { clientId: CLIENT_ID }, { "x-staff": "1" })).status, 403);
            assert.strictEqual((await req("POST", "/api/server-check/settings/release", {}, { "x-staff": "1" })).status, 403);
        });

        await test("page: Check asks Discord now; Unlink by staff is logged with their tag", async () => {
            const before = discord.calls.guilds;
            const r = await req("POST", `/api/server-check/${KHACH}/check`, {}, { "x-staff": "1" });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.body.guilds.length, 3);
            assert.ok(discord.calls.guilds > before);
            const del = await req("DELETE", `/api/server-check/${KHACH}`, null, { "x-staff": "1" });
            assert.deepStrictEqual(del.body, { ok: true });
            assert.ok(logged.some((x) => /lan on the panel unlinked khach/.test(x.text)));
            const again = await req("DELETE", `/api/server-check/${KHACH}`);
            assert.strictEqual(again.status, 404);
            assert.strictEqual(again.body.error, "This account is not linked");
        });
    } finally {
        await new Promise((r) => server.close(r));
    }

    sharedStore.close();
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(failures ? `\n${failures} failed` : "\nall passed");
    process.exit(failures ? 1 : 0);
})();

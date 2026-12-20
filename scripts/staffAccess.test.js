#!/usr/bin/env node
/**
 * Checks for panel access (server/services/staffService.js + accessRoles.js +
 * middleware/auth.js): settings, the role table (defaults, the owner's edits,
 * grants that need their page — Orders revenue down to /api/shop/orders/stats),
 * adding admins and staff, supporters signing in by themselves, the Discord
 * login against a stubbed Discord (identity, what each role needs there, one
 * session at a time, new-device notice), the owner-only default, page gates
 * (view = GET, edit = everything), the audit log and its lines in the panel log
 * channel, the role re-check sweep, and every way a session ends.
 * Run:  node scripts/staffAccess.test.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "staff-test-"));
process.env.SHARED_DB_PATH = path.join(TMP, "shared.sqlite");
process.env.JWT_SECRET = "test-secret-for-staff-access";
// The owner works only on an approved device, or from ADMIN_ALLOWED_IPS
// (services/ownerAccess.js); every request here comes from this IP. Staff are not limited.
process.env.ADMIN_ALLOWED_IPS = "203.0.113.7";

// Stand-in for server/db (discordBus and ownerAccess load it; nothing here reads bots).
const dbPath = require.resolve(path.join(__dirname, "..", "server", "db"));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { get: async () => null, set: async () => {}, find: async () => [], findOne: async () => null } };

// Stand-in for the Supporters page: who is a supporter, and whether still active.
const SUPPORTERS = new Map(); // userId → { userId, userTag, active, joinedAt }
const supPath = require.resolve(path.join(__dirname, "..", "server", "services", "supporterService"));
const notSupporter = () => Object.assign(new Error("Not a supporter"), { status: 404 });
require.cache[supPath] = {
    id: supPath,
    filename: supPath,
    loaded: true,
    exports: {
        get: (id, { active = false } = {}) => {
            const s = SUPPORTERS.get(String(id));
            if (!s || (active && !s.active)) throw notSupporter();
            return s;
        },
        list: ({ all = false } = {}) => [...SUPPORTERS.values()].filter((s) => all || s.active),
    },
};

const axios = require("axios");
const jwt = require("jsonwebtoken");
const sharedStore = require("../server/services/sharedStore");
const discordBus = require("../server/services/discordBus");
const panelLog = require("../server/services/panelLog");

// A panel from before roles: staff rows with ticked pages, sessions without names.
const OLDIE = "700000000000000010";
sharedStore.raw().exec(`
    CREATE TABLE staff (user_id TEXT PRIMARY KEY, user_tag TEXT, avatar TEXT, perms TEXT NOT NULL DEFAULT '{}',
        grants TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL DEFAULT '', added_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        last_login_at INTEGER, roles TEXT, roles_at INTEGER);
    CREATE TABLE staff_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device TEXT, ip TEXT, ua TEXT, discord_token TEXT,
        created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, role_checked_at INTEGER NOT NULL,
        ended_at INTEGER, end_reason TEXT);
`);
sharedStore.raw().prepare("INSERT INTO staff (user_id, user_tag, perms, grants, added_at, updated_at) VALUES (?, 'oldie', ?, ?, 1, 1)").run(OLDIE, JSON.stringify({ stock: "view" }), JSON.stringify(["orders.revenue"]));

const staff = require("../server/services/staffService");
const roles = require("../server/services/accessRoles");
const { authMiddleware, pageAuth, signedInAuth, hasGrant, isOwnerToken, identify } = require("../server/middleware/auth");

// ── Discord stub ─────────────────────────────────────────────────────────────
const GUILD = "1103736775815471257";
const STAFF_ROLE = "1134354122867482716";
const LAN = "953525563878948914"; // staff
const MINH = "612880338590498816"; // staff
const ARNTO = "700000000000000020"; // admin
const SUP = "700000000000000030"; // an active supporter
const KHACH = "700000000000000001"; // has the role, never added

// access token → { user, member: { roles } | 404 | 401 | "down" }
const discord = { tokens: new Map(), codes: new Map(), used: new Set(), lastScope: "identify guilds.members.read" };
let issued = 0;
/** Pretend the person went through Discord: returns the code the callback would carry. */
const discordCode = (userId, member = { roles: [STAFF_ROLE] }) => {
    const code = `code${++issued}`;
    const access = `access${issued}`;
    discord.codes.set(code, access);
    discord.tokens.set(access, { user: { id: userId, username: `u${userId.slice(-3)}`, discriminator: "0", avatar: "abc" }, member });
    return { code, access };
};
const fail = (status, data) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });

axios.post = async (url, body, opts) => {
    assert.ok(url.endsWith("/oauth2/token"), url);
    const p = new URLSearchParams(body);
    assert.strictEqual(p.get("redirect_uri"), "https://panel.example.vn/auth/discord/callback");
    assert.strictEqual(opts.auth.username, "1300000000000000001");
    if (opts.auth.password !== "the-client-secret") throw fail(401, { error: "invalid_client" });
    const code = p.get("code");
    if (!discord.codes.has(code) || discord.used.has(code)) throw fail(400, { error: "invalid_grant" });
    discord.used.add(code);
    return { data: { access_token: discord.codes.get(code), scope: discord.lastScope, token_type: "Bearer" } };
};
axios.get = async (url, opts) => {
    const access = opts.headers.Authorization.replace("Bearer ", "");
    const t = discord.tokens.get(access);
    if (!t) throw fail(401, { message: "401: Unauthorized" });
    if (url.endsWith("/users/@me")) return { data: t.user };
    assert.ok(url.endsWith(`/users/@me/guilds/${GUILD}/member`), url);
    if (t.member === 404) throw fail(404, { code: 10004 });
    if (t.member === 401) throw fail(401, {});
    if (t.member === "down") throw fail(502, {});
    return { data: { roles: t.member.roles } };
};
// What goes to the panel log channel.
const logged = [];
panelLog.add = (kind, text) => logged.push({ kind, text });
const lastLog = () => logged.at(-1) || {};
discordBus.userTag = async (id) => (id === LAN ? "lan" : undefined);

// ── Express stand-ins ────────────────────────────────────────────────────────
const call = (mw, { token, method = "GET", url = "/api/stock/products", query = false } = {}) => {
    const req = {
        headers: token && !query ? { authorization: `Bearer ${token}` } : {},
        query: token && query ? { token } : {},
        method,
        originalUrl: url,
        socket: { remoteAddress: "127.0.0.1" },
    };
    req.headers["x-real-ip"] = "203.0.113.7";
    const res = {
        statusCode: 200,
        handlers: {},
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; return this; },
        on(ev, fn) { this.handlers[ev] = fn; },
    };
    let passed = false;
    mw(req, res, () => { passed = true; });
    return { passed, res, req, finish: () => res.handlers.finish && res.handlers.finish() };
};

const OWNER = jwt.sign({ username: "admin" }, process.env.JWT_SECRET, { expiresIn: "1h" });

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
        assert.strictEqual(err.status, status, `status ${err.status} (${err.message})`);
        if (re) assert.match(err.message, re);
        return err;
    }
    throw new Error(`expected a ${status}`);
};
const login = (userId, member, extra = {}) => {
    const { code } = discordCode(userId, member);
    return staff.login({ code, state: staff.authorizeUrl().state, device: "deviceAAAA1111", ip: "203.0.113.7", ua: "Firefox", ...extra });
};

(async () => {
    console.log("settings");

    await test("not set up until client, secret, redirect, server and role are there", async () => {
        const s = staff.getSettings();
        assert.strictEqual(s.configured, false);
        assert.strictEqual(s.guildId, GUILD);
        assert.strictEqual(s.roleId, STAFF_ROLE);
        assert.throws(() => staff.authorizeUrl(), /not set up/);
        await rejects(() => staff.login({ code: "x", state: "y" }), 503);
    });

    await test("bad values are refused", () => {
        assert.throws(() => staff.setSettings({ clientId: "abc" }), /numeric/);
        assert.throws(() => staff.setSettings({ redirectUri: "http://panel.example.vn/auth/discord/callback" }), /https/);
        assert.throws(() => staff.setSettings({ redirectUri: "https://panel.example.vn/login" }), /auth\/discord\/callback/);
        assert.throws(() => staff.setSettings({ roleId: "staff" }), /Discord ID/);
    });

    await test("the secret is stored sealed and never read back", () => {
        const s = staff.setSettings({
            clientId: "1300000000000000001",
            clientSecret: "the-client-secret",
            redirectUri: "https://panel.example.vn/auth/discord/callback",
        });
        assert.strictEqual(s.configured, true);
        assert.strictEqual(s.hasSecret, true);
        assert.ok(!JSON.stringify(s).includes("the-client-secret"));
        const raw = sharedStore.raw().prepare("SELECT value FROM kv WHERE name = '__staff.settings'").get().value;
        assert.ok(!raw.includes("the-client-secret"));
        // An empty secret keeps the stored one.
        assert.strictEqual(staff.setSettings({ clientSecret: "" }).hasSecret, true);
    });

    await test("the authorize URL asks only for identify + guilds.members.read", () => {
        const { url, state } = staff.authorizeUrl();
        const u = new URL(url);
        assert.strictEqual(u.searchParams.get("scope"), "identify guilds.members.read");
        assert.strictEqual(u.searchParams.get("redirect_uri"), "https://panel.example.vn/auth/discord/callback");
        assert.strictEqual(u.searchParams.get("state"), state);
        assert.ok(staff._checkState(state));
    });

    await test("a tampered or old state is refused", () => {
        const s = staff._makeState();
        const [a, b, c] = s.split(".");
        assert.ok(!staff._checkState(`${a}x.${b}.${c}`));
        assert.ok(!staff._checkState(`${a}.${Number(b) - 1}.${c}`));
        assert.ok(!staff._checkState("garbage"));
        const realNow = Date.now;
        Date.now = () => realNow() + 11 * 60 * 1000;
        try { assert.ok(!staff._checkState(s)); } finally { Date.now = realNow; }
    });

    console.log("roles");

    const SHOP = roles.PAGES.filter((p) => p.section === "Shop").map((p) => p.key);
    const AUTO = roles.PAGES.filter((p) => p.section === "Auto Services").map((p) => p.key);

    await test("admin by default: all of Shop, Auto Services to view, never deleting orders or sellers", () => {
        const a = roles.of("admin");
        for (const k of SHOP) assert.strictEqual(a.perms[k], "edit", k);
        for (const k of AUTO) assert.strictEqual(a.perms[k], "view", k);
        assert.deepStrictEqual(Object.keys(a.perms).sort(), [...SHOP, ...AUTO].sort());
        for (const g of ["orders.revenue", "supporters.money", "stock.items"]) assert.ok(a.grants.includes(g), g);
        for (const g of ["orders.delete", "sellers.delete"]) assert.ok(!a.grants.includes(g), g);
    });

    await test("staff by default: like admin, without revenue, supporters' money or editing sellers", () => {
        const s = roles.of("staff");
        assert.strictEqual(s.perms.orders, "edit");
        assert.strictEqual(s.perms.stock, "edit");
        assert.strictEqual(s.perms.resellers, "edit");
        assert.strictEqual(s.perms.supporters, "view");
        assert.strictEqual(s.perms.sellers, "view");
        for (const k of AUTO) assert.strictEqual(s.perms[k], "view", k);
        for (const g of ["orders.revenue", "supporters.money", "orders.delete", "sellers.delete"]) assert.ok(!s.grants.includes(g), g);
    });

    await test("supporter by default: five pages to view, no goods", () => {
        const s = roles.of("supporter");
        assert.deepStrictEqual(s.perms, { serverCheck: "view", orders: "view", buyers: "view", transcripts: "view", stock: "view" });
        assert.deepStrictEqual(s.grants, []);
        // Open pages are nobody's to give.
        assert.ok(!roles.PAGES.some((p) => roles.OPEN_PAGES.some((o) => o.key === p.key)));
        assert.deepStrictEqual(roles.of("owner"), { perms: {}, grants: [] });
    });

    await test("the owner edits a role: only known pages, levels and grants; each change in the panel log", () => {
        assert.throws(() => roles.setRole("owner", {}), (e) => e.status === 404);
        assert.throws(() => roles.setRole("staff", { perms: { terminal: "edit" } }), /Unknown page/);
        assert.throws(() => roles.setRole("staff", { perms: { stock: "admin" } }), /none, view or edit/);
        assert.throws(() => roles.setRole("staff", { grants: ["orders.everything"] }), /Unknown grant/);
        assert.throws(() => roles.setRole("staff", { grants: "orders.revenue" }), /grants must be/);
        logged.length = 0;
        const t = roles.setRole("staff", { perms: { vouchers: "none", stock: "view" }, grants: { "orders.revenue": true } });
        assert.strictEqual(t.perms.vouchers, "none");
        assert.strictEqual(t.grants["orders.revenue"], true);
        // Left out = kept as it was.
        assert.strictEqual(t.perms.orders, "edit");
        assert.strictEqual(lastLog().kind, "owner");
        assert.match(lastLog().text, /\*\*Staff\*\* role: Stock edit → view, Vouchers edit → none, \+ See revenue$/);
        const s = roles.of("staff");
        assert.ok(!("vouchers" in s.perms));
        assert.ok(s.grants.includes("orders.revenue"));
        // Saving the same again says nothing.
        logged.length = 0;
        roles.setRole("staff", { perms: { stock: "view" } });
        assert.strictEqual(logged.length, 0);
        // A list of grants = exactly those ticked.
        assert.deepStrictEqual(Object.entries(roles.setRole("staff", { grants: ["stock.items"] }).grants).filter(([, v]) => v).map(([k]) => k), ["stock.items"]);
        // Reset = the design again.
        assert.deepStrictEqual(roles.resetRole("staff"), roles.defaults().staff);
    });

    await test("a grant counts only with its page — one that changes things only at Edit", () => {
        roles.setRole("supporter", { grants: { "orders.delete": true, "stock.items": true } });
        // Orders is view for supporters: deleting is not theirs; the goods are, with Stock at view.
        assert.deepStrictEqual(roles.of("supporter").grants, ["stock.items"]);
        roles.setRole("supporter", { perms: { stock: "none" } });
        assert.deepStrictEqual(roles.of("supporter").grants, []);
        roles.resetRole("supporter");
        assert.ok(!staff.has({ perms: { orders: "view" }, grants: ["orders.delete"] }, "orders.delete"));
        assert.ok(staff.has({ perms: { orders: "edit" }, grants: ["orders.delete"] }, "orders.delete"));
        assert.ok(!staff.has({ perms: {}, grants: ["orders.revenue"] }, "orders.revenue"));
        assert.ok(!staff.has({ perms: { orders: "view" }, grants: ["nope"] }, "nope"));
        assert.ok(hasGrant({ kind: "owner", username: "admin" }, "orders.delete"));
    });

    await test("a page the saved table does not know takes its default", () => {
        const saved = JSON.parse(sharedStore.raw().prepare("SELECT value FROM kv WHERE name = ?").get(roles.KV).value);
        delete saved.staff.perms.sellers;
        delete saved.staff.grants["stock.items"];
        sharedStore.raw().prepare("UPDATE kv SET value = ? WHERE name = ?").run(JSON.stringify(saved), roles.KV);
        assert.strictEqual(roles.table().staff.perms.sellers, "view");
        assert.strictEqual(roles.table().staff.grants["stock.items"], true);
    });

    console.log("people");

    await test("someone from before roles is staff, their ticked pages forgotten", () => {
        const old = staff.getStaff(OLDIE);
        assert.strictEqual(old.role, "staff");
        assert.deepStrictEqual(old.perms, roles.of("staff").perms);
        assert.ok(!old.grants.includes("orders.revenue"));
        staff.remove(OLDIE);
    });

    await test("added by Discord ID with a role (staff unless said), with their name when the bot can see it", async () => {
        await rejects(() => staff.add({ userId: "lan" }), 400);
        const lan = await staff.add({ userId: LAN, note: "ca sáng" });
        assert.strictEqual(lan.userTag, "lan");
        assert.strictEqual(lan.role, "staff");
        assert.deepStrictEqual(lan.perms, roles.of("staff").perms);
        assert.match(lastLog().text, /panel access as \*\*Staff\*\*$/);
        await rejects(() => staff.add({ userId: LAN }), 409);
        const minh = await staff.add({ userId: MINH, role: "staff" });
        assert.strictEqual(minh.userTag, null);
        const arnto = await staff.add({ userId: ARNTO, role: "admin" });
        assert.strictEqual(arnto.role, "admin");
        assert.ok(arnto.grants.includes("orders.revenue"));
    });

    await test("only Admin or Staff are given by hand", async () => {
        await rejects(() => staff.add({ userId: KHACH, role: "supporter" }), 400, /Admin or Staff/);
        await rejects(() => staff.add({ userId: KHACH, role: "owner" }), 400);
        assert.throws(() => staff.update(LAN, { role: "supporter" }), /Admin or Staff/);
        assert.throws(() => staff.update(KHACH, { role: "staff" }), /Not an admin or staff member/);
        logged.length = 0;
        assert.strictEqual(staff.update(MINH, { role: "admin" }).role, "admin");
        assert.match(lastLog().text, /made \*\*612880338590498816\*\* \*\*Admin\*\* \(was Staff\)/);
        assert.strictEqual(staff.update(MINH, { role: "staff" }).role, "staff");
    });

    await test("view covers reads, edit covers everything", () => {
        const lan = staff.getStaff(LAN);
        assert.ok(staff.can(lan, "stock", "POST"));
        assert.ok(staff.can(lan, "supporters", "GET"));
        assert.ok(!staff.can(lan, "supporters", "POST"));
        assert.ok(!staff.can(lan, "terminal", "GET"));
        assert.ok(!hasGrant({ kind: "staff", staff: lan }, "orders.revenue"));
        assert.ok(hasGrant({ kind: "staff", staff: staff.getStaff(ARNTO) }, "orders.revenue"));
    });

    await test("supporters come from the Supporters page, active ones only, the staff table winning", () => {
        SUPPORTERS.set(SUP, { userId: SUP, userTag: null, active: true, joinedAt: 5 });
        SUPPORTERS.set(KHACH, { userId: KHACH, userTag: "khach", active: false, joinedAt: 6 });
        SUPPORTERS.set(LAN, { userId: LAN, userTag: "lan", active: true, joinedAt: 7 });
        const sup = staff.getMember(SUP);
        assert.strictEqual(sup.role, "supporter");
        assert.deepStrictEqual(sup.perms, roles.of("supporter").perms);
        assert.strictEqual(staff.getStaff(SUP), undefined);
        assert.strictEqual(staff.getMember(KHACH), null);
        assert.strictEqual(staff.getMember(LAN).role, "staff");
        assert.deepStrictEqual(staff.supporterList().map((s) => s.userId), [SUP]);
        SUPPORTERS.delete(LAN);
    });

    console.log("login");

    let lanToken;
    await test("someone who was never added cannot sign in, Staff role or not", async () => {
        await rejects(() => login(KHACH), 403, /no access/);
    });

    await test("staff need the Staff role", async () => {
        await rejects(() => login(LAN, { roles: ["123456789012345678"] }), 403, /Staff role/);
        await rejects(() => login(LAN, 404), 403, /not in the server/);
    });

    await test("admins need no Discord role, nor to be in the server", async () => {
        const a = await login(ARNTO, { roles: [] }, { device: "deviceADMN0001" });
        assert.strictEqual(identify(a.token).staff.role, "admin");
        const b = await login(ARNTO, 404, { device: "deviceADMN0001" });
        assert.strictEqual(identify(b.token).staff.role, "admin");
        // Discord refusing the check stops anyone.
        await rejects(() => login(ARNTO, 401), 403, /refused/);
    });

    await test("an active supporter signs in by themselves — in the server, no role needed", async () => {
        await rejects(() => login(SUP, 404), 403, /shop's server/);
        await rejects(() => login(KHACH, { roles: [STAFF_ROLE] }), 403, /no access/); // a supporter no more
        logged.length = 0;
        const out = await login(SUP, { roles: [] }, { device: "deviceSUPP0001" });
        assert.strictEqual(out.staff.role, "supporter");
        assert.match(lastLog().text, /signed in as Supporter/);
        const who = identify(out.token);
        assert.deepStrictEqual(who.staff.perms, roles.of("supporter").perms);
        // No staff row: the name and avatar are kept on the session.
        assert.strictEqual(staff.getStaff(SUP), undefined);
        assert.strictEqual(who.staff.userTag, "u030");
        assert.strictEqual(who.staff.avatar, "abc");
        assert.ok(staff.supporterList()[0].online);
        assert.ok(!staff.list().some((s) => s.userId === SUP));
        // Pages: theirs to view, nothing to change.
        assert.ok(call(pageAuth("orders"), { token: out.token }).passed);
        assert.match(call(pageAuth("orders"), { token: out.token, method: "POST" }).res.body.error, /only view/);
        assert.match(call(pageAuth("vouchers"), { token: out.token }).res.body.error, /no access/);
        assert.ok(call(signedInAuth("tools"), { token: out.token }).passed);
        assert.strictEqual(call(authMiddleware, { token: out.token }).res.statusCode, 403);
        // Off the Supporters page: out on the next request.
        SUPPORTERS.get(SUP).active = false;
        assert.throws(() => identify(out.token), (e) => e.status === 401 && e.reason === "removed");
        assert.match(staff.auditLog({ userId: SUP, limit: 5 }).map((a) => a.action).join(","), /login/);
        SUPPORTERS.get(SUP).active = true;
    });

    await test("a code works once, and a wrong secret says so", async () => {
        const { code } = discordCode(LAN);
        const state = staff.authorizeUrl().state;
        await staff.login({ code, state, device: "deviceAAAA1111" });
        await rejects(() => staff.login({ code, state }), 400, /already used/);
        staff.setSettings({ clientSecret: "wrong" });
        await rejects(() => login(LAN), 502, /Client ID/);
        staff.setSettings({ clientSecret: "the-client-secret" });
    });

    await test("missing scopes are refused", async () => {
        discord.lastScope = "identify";
        await rejects(() => login(LAN), 400, /permissions/);
        discord.lastScope = "identify guilds.members.read";
    });

    await test("a good login gives a staff token with their pages", async () => {
        logged.length = 0;
        const out = await login(LAN, undefined, { device: "deviceBBBB2222" });
        lanToken = out.token;
        const who = identify(lanToken);
        assert.strictEqual(who.kind, "staff");
        assert.strictEqual(who.staff.userId, LAN);
        assert.strictEqual(who.staff.role, "staff");
        assert.deepStrictEqual(who.staff.perms, roles.of("staff").perms);
        assert.strictEqual(who.staff.avatar, "abc");
        const decoded = jwt.decode(lanToken);
        assert.ok(decoded.exp - decoded.iat <= 12 * 3600);
    });

    await test("sign-ins go to the panel log, a new device flagged", async () => {
        assert.strictEqual(logged.length, 1);
        assert.strictEqual(logged[0].kind, "staff");
        assert.match(logged[0].text, /\*\*u914\*\* signed in as Staff · 🆕 \*\*new device\*\* · IP 203\.0\.113\.7/);
        const again = await login(LAN, undefined, { device: "deviceBBBB2222" });
        assert.doesNotMatch(lastLog().text, /new device/);
        lanToken = again.token;
    });

    await test("one place at a time: a new login ends the old session", async () => {
        const old = lanToken;
        const fresh = await login(LAN, undefined, { device: "deviceCCCC3333" });
        assert.throws(() => identify(old), (e) => e.status === 401 && e.reason === "replaced");
        assert.strictEqual(identify(fresh.token).staff.userId, LAN);
        assert.match(lastLog().text, /new device.*ended 1 other session/);
        lanToken = fresh.token;
        const active = staff.sessions({ userId: LAN }).filter((s) => s.active);
        assert.strictEqual(active.length, 1);
        assert.ok(staff.list().find((s) => s.userId === LAN).online);
    });

    console.log("gates");

    await test("owner-only routes refuse staff", () => {
        const s = call(authMiddleware, { token: lanToken, url: "/api/bots" });
        assert.ok(!s.passed);
        assert.strictEqual(s.res.statusCode, 403);
        assert.strictEqual(s.res.body.code, "FORBIDDEN");
        assert.ok(call(authMiddleware, { token: OWNER, url: "/api/bots" }).passed);
        const none = call(authMiddleware, {});
        assert.strictEqual(none.res.statusCode, 401);
        assert.strictEqual(none.res.body.code, "AUTH_REQUIRED");
    });

    await test("the terminal and bot logs take the owner's token only", () => {
        // From ADMIN_ALLOWED_IPS (scripts/ownerAccess.test.js checks the device side).
        const home = { socket: { remoteAddress: "127.0.0.1" }, headers: { "x-real-ip": "203.0.113.7" } };
        assert.strictEqual(isOwnerToken(OWNER, home), true);
        assert.strictEqual(isOwnerToken(lanToken, home), false);
        assert.strictEqual(isOwnerToken("garbage", home), false);
        assert.strictEqual(isOwnerToken("", home), false);
        // A token signed for something else is not the owner's either.
        assert.strictEqual(isOwnerToken(jwt.sign({ kind: "other", username: "admin" }, process.env.JWT_SECRET), home), false);
        assert.strictEqual(isOwnerToken(jwt.sign({ foo: 1 }, process.env.JWT_SECRET), home), false);
    });

    await test("view lets GET through and stops writes", () => {
        assert.ok(call(pageAuth("supporters"), { token: lanToken }).passed);
        const w = call(pageAuth("supporters"), { token: lanToken, method: "POST" });
        assert.ok(!w.passed);
        assert.strictEqual(w.res.statusCode, 403);
        assert.match(w.res.body.error, /only view/);
        roles.setRole("staff", { perms: { vouchers: "none" } });
        const other = call(pageAuth("vouchers"), { token: lanToken });
        assert.strictEqual(other.res.statusCode, 403);
        assert.match(other.res.body.error, /no access/);
        roles.resetRole("staff");
    });

    await test("the owner passes every page gate", () => {
        assert.ok(call(pageAuth("supporters"), { token: OWNER, method: "DELETE" }).passed);
    });

    await test("SSE / downloads with ?token= work the same", () => {
        assert.ok(call(pageAuth("stock"), { token: lanToken, query: true }).passed);
        assert.ok(!call(authMiddleware, { token: lanToken, query: true }).passed);
    });

    await test("edit writes go through and land in the audit log", () => {
        const w = call(pageAuth("orders"), { token: lanToken, method: "POST", url: "/api/shop/orders/2612/done?x=1" });
        assert.ok(w.passed);
        w.res.statusCode = 200;
        w.finish();
        const last = staff.auditLog({ userId: LAN, limit: 1 })[0];
        assert.strictEqual(last.action, "POST /api/shop/orders/2612/done");
        assert.strictEqual(last.status, 200);
        assert.strictEqual(last.ip, "203.0.113.7");
        assert.deepStrictEqual(lastLog(), { kind: "staff", text: "**u914** · Orders · `POST /api/shop/orders/2612/done` → ✅ 200" });
    });

    await test("role changes apply to the very next request", () => {
        assert.ok(call(pageAuth("stock"), { token: lanToken, method: "POST" }).passed);
        roles.setRole("staff", { perms: { stock: "view", orders: "none" } });
        assert.strictEqual(call(pageAuth("stock"), { token: lanToken, method: "POST" }).res.statusCode, 403);
        assert.strictEqual(call(pageAuth("orders"), { token: lanToken }).res.statusCode, 403);
        roles.resetRole("staff");
        assert.ok(call(pageAuth("stock"), { token: lanToken, method: "POST" }).passed);
        // And a new role for the person, too.
        staff.update(LAN, { role: "admin" });
        assert.ok(hasGrant(identify(lanToken), "orders.revenue"));
        staff.update(LAN, { role: "staff" });
        assert.ok(!hasGrant(identify(lanToken), "orders.revenue"));
    });

    await test("Tools is open to everyone signed in — a role with no page too — and their writes are audited", async () => {
        const NOPAGE = "700000000000000002";
        await staff.add({ userId: NOPAGE });
        roles.setRole("staff", { perms: Object.fromEntries(roles.PAGES.map((p) => [p.key, "none"])) });
        const { token } = await login(NOPAGE, undefined, { device: "deviceNNNN0001" });
        const me = identify(token);
        assert.deepStrictEqual(me.staff.perms, {});
        const r = call(signedInAuth("tools"), { token, url: "/api/tools/fx/rates" });
        assert.ok(r.passed);
        assert.strictEqual(r.req.auth.kind, "staff");
        assert.strictEqual(r.req.auth.staff.userId, NOPAGE);
        const w = call(signedInAuth("tools"), { token, method: "POST", url: "/api/tools/webhook/lookup?x=1" });
        assert.ok(w.passed);
        w.finish();
        assert.strictEqual(staff.auditLog({ userId: NOPAGE, limit: 1 })[0].action, "POST /api/tools/webhook/lookup");
        assert.match(lastLog().text, / · Tools · `POST \/api\/tools\/webhook\/lookup` → ✅ 200$/);
        // Every other page stays shut, and Tools is nothing to give: it is not a page in perms.
        assert.strictEqual(call(pageAuth("stock"), { token }).res.statusCode, 403);
        assert.strictEqual(call(authMiddleware, { token }).res.statusCode, 403);
        assert.throws(() => roles.setRole("staff", { perms: { tools: "edit" } }), /Unknown page/);
        roles.resetRole("staff");
        // The owner too; nobody signed out.
        const o = call(signedInAuth("tools"), { token: OWNER, method: "POST" });
        assert.ok(o.passed);
        assert.strictEqual(o.req.auth.kind, "owner");
        const none = call(signedInAuth("tools"), {});
        assert.strictEqual(none.res.statusCode, 401);
        assert.strictEqual(none.res.body.code, "AUTH_REQUIRED");
        assert.strictEqual(call(signedInAuth("tools"), { token: "garbage" }).res.statusCode, 401);
        // A session that ended is out of Tools too.
        staff.logout(me.session.id);
        const gone = call(signedInAuth("tools"), { token });
        assert.strictEqual(gone.res.statusCode, 401);
        assert.strictEqual(gone.res.body.reason, "logout");
    });

    console.log("ending sessions");

    await test("losing the Staff role signs them out at the next sweep", async () => {
        const { token } = await login(MINH, undefined, { device: "deviceMMMM0001" });
        // Make both sessions due for a check.
        sharedStore.raw().prepare("UPDATE staff_sessions SET role_checked_at = 0 WHERE ended_at IS NULL").run();
        const minhAccess = [...discord.tokens.entries()].filter(([, v]) => v.user.id === MINH).at(-1)[1];
        minhAccess.member = { roles: [] };
        await staff.sweep();
        assert.throws(() => identify(token), (e) => e.reason === "role_lost");
        assert.strictEqual(identify(lanToken).staff.userId, LAN);
        // Getting the role back is enough to sign in again: the entry stayed.
        assert.ok(staff.getStaff(MINH));
        await login(MINH, undefined, { device: "deviceMMMM0001" });
    });

    await test("Discord being down keeps them in; leaving the server or revoking does not", async () => {
        const lanAccess = [...discord.tokens.entries()].filter(([, v]) => v.user.id === LAN).at(-1)[1];
        sharedStore.raw().prepare("UPDATE staff_sessions SET role_checked_at = 0 WHERE ended_at IS NULL").run();
        lanAccess.member = "down";
        const warn = console.warn;
        console.warn = () => {};
        try { await staff.sweep(); } finally { console.warn = warn; }
        assert.strictEqual(identify(lanToken).staff.userId, LAN);

        const minhAccess = [...discord.tokens.entries()].filter(([, v]) => v.user.id === MINH).at(-1)[1];
        minhAccess.member = 404;
        lanAccess.member = 401;
        sharedStore.raw().prepare("UPDATE staff_sessions SET role_checked_at = 0 WHERE ended_at IS NULL").run();
        const log = console.log;
        console.log = () => {};
        try { await staff.sweep(); } finally { console.log = log; }
        assert.throws(() => identify(lanToken), (e) => e.reason === "discord_revoked");
        const minh = staff.sessions({ userId: MINH })[0];
        assert.strictEqual(minh.endReason, "left_guild");
    });

    await test("the re-check asks each role only for what it needs", async () => {
        const admin = await login(ARNTO, { roles: [STAFF_ROLE] }, { device: "deviceADMN0001" });
        const sup = await login(SUP, { roles: [STAFF_ROLE] }, { device: "deviceSUPP0001" });
        const accessOf = (id) => [...discord.tokens.entries()].filter(([, v]) => v.user.id === id).at(-1)[1];
        const sweepNow = async () => {
            sharedStore.raw().prepare("UPDATE staff_sessions SET role_checked_at = 0 WHERE ended_at IS NULL").run();
            const log = console.log;
            console.log = () => {};
            try { await staff.sweep(); } finally { console.log = log; }
        };
        // No Staff role: fine for an admin and a supporter.
        accessOf(ARNTO).member = { roles: [] };
        accessOf(SUP).member = { roles: [] };
        await sweepNow();
        assert.strictEqual(identify(admin.token).staff.role, "admin");
        assert.strictEqual(identify(sup.token).staff.role, "supporter");
        // Out of the server: the admin stays, the supporter goes.
        accessOf(ARNTO).member = 404;
        accessOf(SUP).member = 404;
        await sweepNow();
        assert.strictEqual(identify(admin.token).staff.role, "admin");
        assert.throws(() => identify(sup.token), (e) => e.reason === "left_guild");
        // Revoked: the panel cannot check them any more — even an admin goes.
        accessOf(ARNTO).member = 401;
        await sweepNow();
        assert.throws(() => identify(admin.token), (e) => e.reason === "discord_revoked");
    });

    await test("the owner can sign one session out", async () => {
        const { token } = await login(LAN, undefined, { device: "deviceBBBB2222" });
        const sid = jwt.decode(token).sid;
        staff.kick(sid);
        assert.throws(() => identify(token), (e) => e.reason === "kicked");
        assert.throws(() => staff.kick(sid), /already ended/);
        assert.strictEqual(staff.auditLog({ userId: LAN, limit: 1 })[0].action, "kicked by owner");
    });

    await test("signing out ends the session", async () => {
        const { token } = await login(LAN, undefined, { device: "deviceBBBB2222" });
        staff.logout(jwt.decode(token).sid);
        assert.throws(() => identify(token), (e) => e.reason === "logout");
    });

    await test("expired sessions end", async () => {
        const { token } = await login(LAN, undefined, { device: "deviceBBBB2222" });
        sharedStore.raw().prepare("UPDATE staff_sessions SET expires_at = 1 WHERE id = ?").run(jwt.decode(token).sid);
        assert.throws(() => identify(token), (e) => e.reason === "expired");
    });

    await test("removing someone ends their session and keeps the audit", async () => {
        const { token } = await login(LAN, undefined, { device: "deviceBBBB2222" });
        staff.remove(LAN);
        assert.throws(() => identify(token), (e) => e.reason === "removed");
        await rejects(() => login(LAN), 403, /no access/);
        assert.ok(staff.auditLog({ userId: LAN }).length > 3);
        assert.ok(!staff.list().some((s) => s.userId === LAN));
    });

    await test("a session row can't be borrowed by another user's token", async () => {
        await staff.add({ userId: LAN, role: "staff" });
        const { token } = await login(LAN, undefined, { device: "deviceBBBB2222" });
        const forged = jwt.sign({ kind: "staff", sub: MINH, sid: jwt.decode(token).sid }, process.env.JWT_SECRET);
        assert.throws(() => identify(forged), (e) => e.status === 401);
    });

    await test("ended sessions drop the stored Discord token", () => {
        const rows = sharedStore.raw().prepare("SELECT discord_token FROM staff_sessions WHERE ended_at IS NOT NULL").all();
        assert.ok(rows.length > 3);
        assert.ok(rows.every((r) => r.discord_token === null));
        const live = sharedStore.raw().prepare("SELECT discord_token FROM staff_sessions WHERE ended_at IS NULL").all();
        assert.ok(live.every((r) => r.discord_token && !r.discord_token.includes("access")));
    });

    console.log("orders revenue");

    await test("/api/shop/orders/stats has revenue only for the owner and staff with the grant", async () => {
        const express = require("express");
        const giftPath = require.resolve("../server/services/decorGiftService");
        require.cache[giftPath] = { id: giftPath, filename: giftPath, loaded: true, exports: {} };
        const orderService = require("../server/services/orderService");
        orderService.getStats = async () => ({
            total: 3, pending: 1, completed: 2, cancelled: 0, buyers: 2, revenue: 150000,
            bySeller: { a: { name: "ArnTo", total: 2, completed: 1, revenue: 100000 }, b: { name: "KhaiDev", total: 1, completed: 1, revenue: 50000 } },
        });
        const app = express();
        app.use("/api/shop", pageAuth("orders"), require("../server/routes/shopOrders"));
        const server = app.listen(0, "127.0.0.1");
        await new Promise((r) => server.once("listening", r));
        const stats = (token) =>
            new Promise((resolve, reject) => {
                const req = require("http").request(
                    // As nginx hands it over: the browser's address in X-Real-IP.
                    { host: "127.0.0.1", port: server.address().port, path: "/api/shop/orders/stats", agent: false, headers: { authorization: `Bearer ${token}`, "x-real-ip": "203.0.113.7" } },
                    (res) => {
                        let out = "";
                        res.on("data", (c) => (out += c));
                        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(out) }));
                    },
                );
                req.on("error", reject);
                req.end();
            });
        try {
            const mine = await stats(OWNER);
            assert.strictEqual(mine.body.revenue, 150000);
            assert.strictEqual(mine.body.bySeller.a.revenue, 100000);

            // Staff: no revenue by default.
            const { token } = await login(LAN, undefined, { device: "deviceBBBB2222" });
            const without = await stats(token);
            assert.strictEqual(without.status, 200);
            assert.ok(!JSON.stringify(without.body).includes("revenue"), JSON.stringify(without.body));
            assert.strictEqual(without.body.total, 3);
            assert.deepStrictEqual(without.body.bySeller.a, { name: "ArnTo", total: 2, completed: 1 });

            // Ticking it on the role counts from the next request, no new sign-in needed.
            roles.setRole("staff", { grants: { "orders.revenue": true } });
            const withIt = await stats(token);
            assert.strictEqual(withIt.body.revenue, 150000);
            assert.strictEqual(withIt.body.bySeller.b.revenue, 50000);

            roles.setRole("staff", { perms: { orders: "none" } });
            assert.strictEqual((await stats(token)).status, 403);
            roles.resetRole("staff");
        } finally {
            await new Promise((r) => server.close(r));
        }
    });

    sharedStore.close();
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(failures ? `\n${failures} failed` : "\nall passed");
    process.exit(failures ? 1 : 0);
})();

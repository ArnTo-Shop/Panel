const crypto = require("crypto");
const axios = require("axios");
const sharedStore = require("./sharedStore");
const agentCrypto = require("./agentCrypto");
const panelLog = require("./panelLog");
const lifecycle = require("./lifecycle");
const staffService = require("./staffService");
const supporterService = require("./supporterService");

// ─────────────────────────────────────────────────────────────────────────────
//  Server Check — which Discord servers a person owns.
//
//  Staff and supporters run /check server user:@someone on ArnTo-assistant.
//  Discord only tells who owns a server through OAuth2, so the person being
//  checked links their account once (scopes identify + guilds) with the
//  ArnTo-Check application — a Discord app that exists only for that consent
//  screen: no commands, never added to a server, nothing running behind it.
//  Its client id / secret are the settings below. The panel keeps the refresh
//  token and asks Discord GET /users/@me/guilds — every guild there carries
//  `owner` — whenever someone checks them again.
//
//    who may check   staff (the Staff page list) and active supporters
//                    (Supporters page). There is no separate admin list: the
//                    user chose that (2026-12-16).
//    who may unlink  staff, with /check unlink — or anyone with edit on the
//                    Server Check page. Unlinking revokes the token at Discord.
//    the link        the bot answers "not linked" with a link the panel signs
//                    for THAT person (and the channel the check ran in). After
//                    the consent screen Discord sends the browser to arnto-link
//                    (a Vercel function on a neutral domain): it hands the
//                    one-time code to POST /api/public/server-check/callback
//                    server-side and sends the person back to the ticket —
//                    their browser never sees a panel address. Someone else's
//                    account on the link is refused and its token revoked at once.
//    the bot         ArnTo-assistant (functions/serverCheck.js); it only ever
//                    talks to the panel (/api/external/server-check);
//                    the panel never calls it. The first project key that
//                    calls owns the routes (like Supporters / Ticket menus);
//                    the owner can release it on the page.
//
//  Discord can take access away at any moment (the person removes the app under
//  Authorized Apps): the next refresh or call answers 401 / invalid_grant and
//  the link is marked revoked — the token is dropped, the bot shows the link again.
//
//  A link is kept one week (the user's rule, 2026-12-17): KEEP_MS after the
//  person linked, the panel revokes it at Discord and forgets it, as if staff
//  had unlinked them — the next /check posts a new link. An hourly sweep does it
//  (lifecycle-guarded), and a check that finds an overdue link ends it on the
//  spot, so nobody is ever checked past the week. Linking again starts a new week.
//
//  Storage: data/shared.sqlite, table server_links (travels with a panel move).
//  Tokens are sealed with AES-256-GCM (agentCrypto) and never leave the panel.
// ─────────────────────────────────────────────────────────────────────────────

const SETTINGS = "__serverCheck.settings";
const DISCORD_API = "https://discord.com/api/v10";
const SCOPES = ["identify", "guilds"];
// A link the bot shows stays usable a day; Retry on the message makes a new one.
const LINK_TTL_MS = 24 * 60 * 60 * 1000;
// Two clicks on Retry (or two staff checking the same person) share one call to Discord.
const RECHECK_MS = 30 * 1000;
// Refresh the access token this long before Discord says it ends.
const REFRESH_EARLY_MS = 60 * 1000;
// How long a link lives after the person linked (then it is unlinked by itself).
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 60 * 1000;
const SNOWFLAKE = /^\d{15,25}$/;
const DISCORD_EPOCH = 1420070400000n;

const httpError = (status, message, vi, extra) => Object.assign(new Error(message), { status, vi }, extra || {});
const now = () => Date.now();
const str = (v, max) => String(v ?? "").trim().slice(0, max);

// ── Storage ──────────────────────────────────────────────────────────────────

let made = null;
const conn = () => {
    const c = sharedStore.raw();
    if (made === c) return c;
    c.exec(`
        CREATE TABLE IF NOT EXISTS server_links (
            user_id TEXT PRIMARY KEY,
            user_tag TEXT,
            avatar TEXT,                 -- Discord avatar hash
            token TEXT,                  -- { access, refresh, expiresAt } AES-GCM (JSON); NULL once revoked
            linked_at INTEGER NOT NULL,
            linked_in TEXT,              -- "guildId/channelId" the link was made from
            checked_at INTEGER,
            guilds TEXT,                 -- the owned servers from the last check (JSON)
            check_count INTEGER NOT NULL DEFAULT 0,
            revoked_at INTEGER,          -- Discord refused the token (they removed the app)
            updated_at INTEGER NOT NULL
        );
    `);
    made = c;
    return c;
};

const kvGet = (name) => {
    const r = conn().prepare("SELECT value FROM kv WHERE name = ?").get(name);
    return r ? JSON.parse(r.value) : null;
};
const kvSet = (name, value) => conn().prepare("INSERT OR REPLACE INTO kv (name, value) VALUES (?, ?)").run(name, JSON.stringify(value));

const secret = () => {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET is not set");
    return process.env.JWT_SECRET;
};
const seal = (obj) => JSON.stringify(agentCrypto.encrypt(JSON.stringify(obj), secret()));
const unseal = (json) => JSON.parse(agentCrypto.decrypt(JSON.parse(json), secret()));

// ── Settings ─────────────────────────────────────────────────────────────────

const rawSettings = () => ({
    clientId: "",
    secretEnc: null,
    redirectUri: "",
    owner: null, // the project (bot id) whose key may call /api/external/server-check
    ...(kvGet(SETTINGS) || {}),
});

const isConfigured = (s = rawSettings()) => !!(s.clientId && s.secretEnc && s.redirectUri);

/** What the page shows — the client secret never leaves the panel. */
const getSettings = () => {
    const s = rawSettings();
    return { clientId: s.clientId, hasSecret: !!s.secretEnc, redirectUri: s.redirectUri, owner: s.owner, configured: isConfigured(s) };
};

const setSettings = (patch = {}) => {
    const s = rawSettings();
    const next = { ...s };
    if (patch.clientId !== undefined) {
        const v = str(patch.clientId, 25);
        if (v && !SNOWFLAKE.test(v)) throw httpError(400, "The Client ID is the application's numeric ID");
        next.clientId = v;
    }
    // Empty = keep the stored one; it is never sent back to the browser.
    if (patch.clientSecret !== undefined && str(patch.clientSecret, 200)) next.secretEnc = JSON.stringify(agentCrypto.encrypt(str(patch.clientSecret, 200), secret()));
    if (patch.redirectUri !== undefined) {
        const v = str(patch.redirectUri, 300);
        if (v) {
            let u;
            try {
                u = new URL(v);
            } catch {
                throw httpError(400, "The redirect URL is not a valid URL");
            }
            if (u.protocol !== "https:") throw httpError(400, "The redirect URL must be https");
        }
        next.redirectUri = v;
    }
    kvSet(SETTINGS, next);
    panelLog.add("owner", "Owner changed the Server Check settings");
    return getSettings();
};

/** Let another project's key take the bot routes (the next one that calls). */
const releaseOwner = () => {
    const s = rawSettings();
    kvSet(SETTINGS, { ...s, owner: null });
    panelLog.add("owner", "Owner released the Server Check bot project — the next project that calls takes it");
    return getSettings();
};

/** The first project key that calls owns the bot routes. Throws for any other. */
const claim = (botId) => {
    if (!botId) throw httpError(403, "Server Check needs a project API key, not the shared key", "Cần API key riêng của project, không dùng key chung.");
    const s = rawSettings();
    if (!s.owner) {
        kvSet(SETTINGS, { ...s, owner: botId });
        return;
    }
    if (s.owner !== botId) throw httpError(403, "Another project owns Server Check", "Project khác đang giữ Server Check trên panel.");
};

const clientSecret = (s) => agentCrypto.decrypt(JSON.parse(s.secretEnc), secret());

const requireConfigured = () => {
    const s = rawSettings();
    if (!isConfigured(s)) throw httpError(503, "Server Check is not set up on the panel yet", "Server Check chưa được cài trên panel (Client ID / Secret / Redirect URL).");
    return s;
};

// ── Who may use it ───────────────────────────────────────────────────────────

/** "staff" | "supporter" | null — from the Staff and Supporters pages. */
const roleOf = (userId) => {
    if (!userId) return null;
    if (staffService.getStaff(userId)) return "staff";
    try {
        supporterService.get(userId, { active: true });
        return "supporter";
    } catch {
        return null;
    }
};

const ALLOWED = { check: ["staff", "supporter"], unlink: ["staff"] };

const requireRole = (actorId, action) => {
    const role = roleOf(str(actorId, 25));
    if (!role || !ALLOWED[action].includes(role)) {
        throw httpError(
            403,
            action === "unlink" ? "Only staff can unlink" : "Only staff and supporters can check",
            action === "unlink" ? "Chỉ staff mới huỷ liên kết được." : "Chỉ staff và supporter mới dùng được lệnh này.",
            { code: "FORBIDDEN" },
        );
    }
    return role;
};

// ── The signed link ──────────────────────────────────────────────────────────

const sign = (text) => crypto.createHmac("sha256", secret()).update(`server-check:${text}`).digest("base64url");

/** state = base64url({ u, n, g, c, t, r }).signature — who it is for and where to send them back. */
const makeState = ({ userId, userName, guildId, channelId }) => {
    const body = Buffer.from(
        JSON.stringify({
            u: userId,
            n: str(userName, 40) || null,
            g: SNOWFLAKE.test(String(guildId || "")) ? String(guildId) : null,
            c: SNOWFLAKE.test(String(channelId || "")) ? String(channelId) : null,
            t: now(),
            r: crypto.randomBytes(6).toString("base64url"),
        }),
    ).toString("base64url");
    return `${body}.${sign(body)}`;
};

const readState = (state) => {
    const parts = String(state || "").split(".");
    const bad = () => httpError(400, "The link is invalid", "Link không hợp lệ. Nhờ staff bấm Thử lại để lấy link mới.");
    if (parts.length !== 2 || parts[0].length > 600) throw bad();
    const want = Buffer.from(sign(parts[0]));
    const got = Buffer.from(parts[1]);
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) throw bad();
    let s;
    try {
        s = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    } catch {
        throw bad();
    }
    if (!SNOWFLAKE.test(String(s.u || "")) || !Number.isFinite(s.t)) throw bad();
    if (now() - s.t > LINK_TTL_MS) throw httpError(410, "The link has expired", "Link đã hết hạn. Nhờ staff bấm Thử lại để lấy link mới.");
    return s;
};

const linkUrl = (s, target) => {
    const q = new URLSearchParams({
        client_id: s.clientId,
        response_type: "code",
        redirect_uri: s.redirectUri,
        scope: SCOPES.join(" "),
        state: makeState(target),
    });
    return `https://discord.com/oauth2/authorize?${q}`;
};

/** Where the person lands after linking: the channel the check ran in. */
const backTo = (st) => (st.c ? `https://discord.com/channels/${st.g || "@me"}/${st.c}` : "https://discord.com/app");

// ── Discord ──────────────────────────────────────────────────────────────────

const tokenCall = async (s, params) => {
    const { data } = await axios.post(`${DISCORD_API}/oauth2/token`, new URLSearchParams(params).toString(), {
        auth: { username: s.clientId, password: clientSecret(s) },
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        timeout: 10_000,
    });
    return data;
};

const tokenOf = (data) => ({ access: data.access_token, refresh: data.refresh_token, expiresAt: now() + Number(data.expires_in || 0) * 1000 });

/** Best effort: Discord forgets the grant. A failure only means it is already gone. */
const revoke = async (s, token) => {
    if (!token) return;
    try {
        await axios.post(
            `${DISCORD_API}/oauth2/token/revoke`,
            new URLSearchParams({ token, token_type_hint: "refresh_token" }).toString(),
            { auth: { username: s.clientId, password: clientSecret(s) }, headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10_000 },
        );
    } catch {
        /* already revoked, or Discord down — the row goes either way */
    }
};

const discordGet = (path, access) => axios.get(`${DISCORD_API}${path}`, { headers: { Authorization: `Bearer ${access}` }, timeout: 10_000 });

const createdAt = (id) => {
    try {
        return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
    } catch {
        return null;
    }
};

/** Every server they are in, the owned ones kept — largest first. */
const fetchOwned = async (access) => {
    const owned = [];
    let after = null;
    // 200 a page; nobody can be in more than 200 servers, so this is one or two calls.
    for (let page = 0; page < 5; page++) {
        const q = new URLSearchParams({ limit: "200", with_counts: "true" });
        if (after) q.set("after", after);
        const { data } = await discordGet(`/users/@me/guilds?${q}`, access);
        const list = Array.isArray(data) ? data : [];
        for (const g of list) {
            if (!g.owner) continue;
            owned.push({ id: g.id, name: g.name, icon: g.icon || null, members: g.approximate_member_count ?? null, createdAt: createdAt(g.id) });
        }
        if (list.length < 200) break;
        after = list[list.length - 1].id;
    }
    return owned.sort((a, b) => (b.members || 0) - (a.members || 0));
};

const discordFailure = (err) => {
    const st = err.response?.status;
    if (st === 429) return httpError(503, "Discord is rate limiting the check — try again in a moment", "Discord đang giới hạn, thử lại sau ít phút.");
    return httpError(502, `Discord did not answer: ${err.response?.data?.message || err.message}`, "Không hỏi được Discord, thử lại sau.");
};

// ── Links ────────────────────────────────────────────────────────────────────

const parse = (json, fallback) => {
    try {
        return json ? JSON.parse(json) : fallback;
    } catch {
        return fallback;
    }
};

const toLink = (r) =>
    r && {
        userId: r.user_id,
        userTag: r.user_tag,
        avatar: r.avatar,
        status: r.token ? "linked" : "revoked",
        linkedAt: r.linked_at,
        expiresAt: r.linked_at + KEEP_MS,
        checkedAt: r.checked_at,
        checkCount: r.check_count,
        revokedAt: r.revoked_at,
        guilds: parse(r.guilds, null),
    };

const row = (userId) => conn().prepare("SELECT * FROM server_links WHERE user_id = ?").get(String(userId));

const overdue = (r, t = now()) => !!r && r.linked_at + KEEP_MS <= t;

const list = () => conn().prepare("SELECT * FROM server_links ORDER BY COALESCE(checked_at, linked_at) DESC").all().map(toLink);

const who = (r) => (r.user_tag ? `${r.user_tag} (${r.user_id})` : r.user_id);

/**
 * The week is up: Discord revokes the grant, the row goes. Deleted only if it
 * is still the same link — someone who linked again meanwhile keeps the new one.
 */
const expire = async (r) => {
    const s = rawSettings();
    if (r.token && isConfigured(s)) {
        let refresh = null;
        try {
            refresh = unseal(r.token).refresh;
        } catch {
            /* sealed with an old JWT_SECRET: nothing to revoke with, the row still goes */
        }
        await revoke(s, refresh);
    }
    const gone = conn().prepare("DELETE FROM server_links WHERE user_id = ? AND linked_at = ?").run(r.user_id, r.linked_at).changes;
    if (gone) panelLog.add("notice", `Server Check: ${who(r)} unlinked automatically — links are kept ${KEEP_MS / 86_400_000} days`);
    return gone > 0;
};

/** The person's link, or null — one past its week is ended first. */
const current = async (userId) => {
    const r = row(userId);
    if (!overdue(r)) return r || null;
    await expire(r);
    return row(userId) || null;
};

/** Hourly: end every link older than KEEP_MS. → how many went. */
const sweep = async () => {
    const due = conn().prepare("SELECT * FROM server_links WHERE linked_at <= ?").all(now() - KEEP_MS);
    let n = 0;
    for (const r of due) if (await expire(r)) n++;
    return n;
};

const start = () => {
    setInterval(lifecycle.guard(() => sweep().catch((e) => console.error("[ServerCheck] Sweep failed:", e.message))), SWEEP_EVERY_MS);
    // A panel that was down (or just moved) ends what fell due meanwhile, soon after it starts.
    setTimeout(lifecycle.guard(() => sweep().catch((e) => console.error("[ServerCheck] Sweep failed:", e.message))), 60_000);
};

/** Discord took access away: drop the token, keep that it happened. */
const markRevoked = (r) => {
    conn().prepare("UPDATE server_links SET token = NULL, guilds = NULL, revoked_at = ?, updated_at = ? WHERE user_id = ?").run(now(), now(), r.user_id);
    panelLog.add("notice", `Server Check: ${who(r)} removed the app's access on Discord — they need to link again`);
};

/**
 * The owned servers of a linked person, asked of Discord now (or within
 * RECHECK_MS). null = not linked / access gone.
 */
const ownedOf = async (r, s, { force = false } = {}) => {
    if (!r?.token) return null;
    if (!force && r.checked_at && now() - r.checked_at < RECHECK_MS && r.guilds) {
        return { guilds: parse(r.guilds, []), checkedAt: r.checked_at };
    }
    let tok = unseal(r.token);
    if (!tok.access || now() > tok.expiresAt - REFRESH_EARLY_MS) {
        try {
            tok = tokenOf(await tokenCall(s, { grant_type: "refresh_token", refresh_token: tok.refresh }));
        } catch (err) {
            const e = err.response?.data?.error;
            if (e === "invalid_grant" || err.response?.status === 401) {
                markRevoked(r);
                return null;
            }
            throw discordFailure(err);
        }
        // Discord hands out a new refresh token each time; the old one is dead now.
        conn().prepare("UPDATE server_links SET token = ?, updated_at = ? WHERE user_id = ?").run(seal(tok), now(), r.user_id);
    }
    let guilds;
    try {
        guilds = await fetchOwned(tok.access);
    } catch (err) {
        if (err.response?.status === 401) {
            markRevoked(r);
            return null;
        }
        throw discordFailure(err);
    }
    const at = now();
    conn()
        .prepare("UPDATE server_links SET guilds = ?, checked_at = ?, check_count = check_count + 1, updated_at = ? WHERE user_id = ?")
        .run(JSON.stringify(guilds), at, at, r.user_id);
    return { guilds, checkedAt: at };
};

/**
 * The bot's /check server (and its Retry button).
 * { actorId, userId, userName, guildId, channelId } →
 *   { linked: true, user, guilds, checkedAt } | { linked: false, revoked, linkUrl }
 */
const check = async ({ actorId, userId, userName, guildId, channelId } = {}) => {
    requireRole(actorId, "check");
    const id = str(userId, 25);
    if (!SNOWFLAKE.test(id)) throw httpError(400, "userId must be a Discord ID", "ID người dùng không hợp lệ.");
    const s = requireConfigured();
    const r = await current(id);
    const owned = await ownedOf(r, s);
    if (owned) {
        return { linked: true, user: { id, tag: r.user_tag }, guilds: owned.guilds, checkedAt: owned.checkedAt, expiresAt: r.linked_at + KEEP_MS };
    }
    const after = row(id);
    return { linked: false, revoked: !!after?.revoked_at, linkUrl: linkUrl(s, { userId: id, userName, guildId, channelId }) };
};

/** The page's Check button — same call, always fresh. */
const recheck = async (userId) => {
    const s = requireConfigured();
    const was = row(userId);
    const r = await current(userId);
    if (!r && was) throw httpError(410, `This link ended — links are kept ${KEEP_MS / 86_400_000} days`);
    if (!r) throw httpError(404, "This account is not linked");
    if (!r.token) throw httpError(409, "This person removed the app's access — they need to link again");
    const owned = await ownedOf(r, s, { force: true });
    if (!owned) throw httpError(409, "This person removed the app's access — they need to link again");
    return toLink(row(userId));
};

/**
 * POST /api/public/server-check/callback — the arnto-link function hands over
 * Discord's one-time code. → { redirect } (the ticket channel)
 */
const callback = async ({ code, state } = {}) => {
    const st = readState(state);
    const s = requireConfigured();
    if (!code || typeof code !== "string" || code.length > 200) throw httpError(400, "Discord did not send a code", "Discord không gửi mã liên kết. Hãy bấm lại link.");

    let tok;
    let scopes;
    try {
        const data = await tokenCall(s, { grant_type: "authorization_code", code, redirect_uri: s.redirectUri });
        tok = tokenOf(data);
        scopes = String(data.scope || "").split(" ");
    } catch (err) {
        const d = err.response?.data;
        if (d?.error === "invalid_grant") throw httpError(400, "The code was already used or has expired", "Mã liên kết đã dùng hoặc hết hạn. Hãy bấm lại link.");
        if (d?.error === "invalid_client") throw httpError(502, "Discord refused the Client ID / Secret on the Server Check page", "Liên kết đang lỗi phía shop, báo staff giúp nhé.");
        throw httpError(502, `Discord did not answer: ${d?.error_description || d?.error || err.message}`, "Không kết nối được Discord, thử lại sau.");
    }
    if (!SCOPES.every((x) => scopes.includes(x))) {
        await revoke(s, tok.refresh);
        throw httpError(400, "Discord did not grant the scopes", "Bạn cần đồng ý đủ quyền trên trang Discord. Hãy bấm lại link.");
    }

    let me;
    try {
        me = (await discordGet("/users/@me", tok.access)).data;
    } catch (err) {
        await revoke(s, tok.refresh);
        throw httpError(502, `Could not read the account: ${err.message}`, "Không đọc được tài khoản Discord, thử lại sau.");
    }
    if (String(me.id) !== st.u) {
        // Somebody else's account on this link: nothing of theirs is kept.
        await revoke(s, tok.refresh);
        const forWhom = st.n ? `@${st.n}` : "người được kiểm tra";
        throw httpError(403, "The link was opened with another Discord account", `Link này dành cho ${forWhom}. Bạn đang đăng nhập Discord bằng tài khoản khác — hãy đăng nhập đúng tài khoản rồi bấm lại link.`);
    }

    const old = row(me.id);
    if (old?.token) await revoke(s, unseal(old.token).refresh); // a second link replaces the first grant
    const at = now();
    const tag = me.discriminator && me.discriminator !== "0" ? `${me.username}#${me.discriminator}` : me.username;
    conn()
        .prepare(
            `INSERT INTO server_links (user_id, user_tag, avatar, token, linked_at, linked_in, checked_at, guilds, check_count, revoked_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?)
             ON CONFLICT(user_id) DO UPDATE SET user_tag = excluded.user_tag, avatar = excluded.avatar, token = excluded.token,
                 linked_at = excluded.linked_at, linked_in = excluded.linked_in, checked_at = NULL, guilds = NULL, revoked_at = NULL,
                 updated_at = excluded.updated_at`,
        )
        .run(me.id, tag, me.avatar || null, seal(tok), at, st.c ? `${st.g || "@me"}/${st.c}` : null, at);
    panelLog.add("notice", `Server Check: ${tag} (${me.id}) linked their account`);
    return { redirect: backTo(st) };
};

/**
 * Forget a link: Discord revokes the grant, the row goes.
 * `by` = "Owner" | a staff tag — for the panel log.
 */
const unlink = async (userId, by) => {
    const r = row(userId);
    if (!r) throw httpError(404, "This account is not linked", "Người này chưa liên kết.");
    const s = rawSettings();
    if (r.token && isConfigured(s)) await revoke(s, unseal(r.token).refresh);
    conn().prepare("DELETE FROM server_links WHERE user_id = ?").run(r.user_id);
    panelLog.add("notice", `Server Check: ${by || "Someone"} unlinked ${who(r)}`);
    return { ok: true };
};

/** The bot's /check unlink. */
const unlinkFromBot = async ({ actorId, actorTag, userId } = {}) => {
    requireRole(actorId, "unlink");
    const id = str(userId, 25);
    if (!SNOWFLAKE.test(id)) throw httpError(400, "userId must be a Discord ID", "ID người dùng không hợp lệ.");
    return unlink(id, `${str(actorTag, 40) || "staff"} (${str(actorId, 25)}) on Discord`);
};

module.exports = {
    SCOPES,
    LINK_TTL_MS,
    KEEP_MS,
    start,
    sweep,
    getSettings,
    setSettings,
    releaseOwner,
    claim,
    roleOf,
    list,
    check,
    recheck,
    callback,
    unlink,
    unlinkFromBot,
    // tests
    _makeState: makeState,
    _readState: readState,
};

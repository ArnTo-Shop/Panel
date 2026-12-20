const crypto = require("crypto");
const axios = require("axios");
const jwt = require("jsonwebtoken");
const sharedStore = require("./sharedStore");
const agentCrypto = require("./agentCrypto");
const lifecycle = require("./lifecycle");
const panelLog = require("./panelLog");
const accessRoles = require("./accessRoles");

// ─────────────────────────────────────────────────────────────────────────────
//  Panel access for everyone but the owner — admins, staff and supporters.
//
//  They have no panel password, so there is nothing to hand to a friend: they
//  sign in with their own Discord account (OAuth2, scopes identify +
//  guilds.members.read). To let someone else in they would have to give away
//  that whole Discord account.
//
//    who            admins and staff: the owner adds each Discord user by hand,
//                   with their role (the `staff` table). Staff must hold the
//                   Staff role in the shop's server — REQUIRED but not enough;
//                   the panel never gives or takes it, it only checks it, at
//                   login and every ROLE_CHECK_MS while signed in (losing it
//                   ends the session; getting it back is enough to sign in
//                   again). Admins need no Discord role.
//                   Supporters: every ACTIVE supporter of the Supporters page,
//                   by themselves (user, 2026-12-20) — while still in the
//                   shop's server. Leaving the list ends their session. Someone
//                   in both lists is what the `staff` table says.
//    what           their ROLE's pages (services/accessRoles.js — the owner
//                   edits each role on Panel Settings → Access): per page
//                   "view" (GET) or "edit" (everything), plus GRANTS (parts of
//                   a page held back unless ticked). Every other route is the
//                   owner's alone (middleware/auth.js — deny by default).
//                   `perms` / `grants` on a person are their role's, worked out
//                   on each read: a role change counts on the very next request.
//    one at a time  a new login ends the user's other sessions, so two people
//                   sharing one account keep throwing each other out. Every
//                   sign-in (flagged when the device is new), sign-out and
//                   change they make is in the audit log AND in the panel log
//                   channel (services/panelLog.js), as are the owner's changes
//                   to who has access.
//
//  Discord sends people back to ONE fixed address: the launcher
//  (panel-launcher on Vercel), which forwards /auth/discord/callback?code=…
//  to whichever panel is active — so a panel move changes nothing in the
//  Discord Developer Portal. The client secret stays here; the launcher only
//  ever sees the one-time code, worthless without it.
//
//  Storage: data/shared.sqlite (travels with a panel move). Sessions are rows,
//  not just signed tokens, so the owner can end one at any moment.
// ─────────────────────────────────────────────────────────────────────────────

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ROLE_CHECK_MS = 10 * 60 * 1000;
const SWEEP_EVERY_MS = 2 * 60 * 1000;
const TOUCH_EVERY_MS = 60 * 1000;
const STATE_TTL_MS = 10 * 60 * 1000;
const AUDIT_KEEP = 5000;
const SESSIONS_KEEP_DAYS = 90;
const SETTINGS = "__staff.settings";
const DISCORD_API = "https://discord.com/api/v10";
const SCOPES = "identify guilds.members.read";

// ArnTo Shop's server and its Staff role — both editable on the page.
const DEFAULT_GUILD_ID = "1103736775815471257";
const DEFAULT_ROLE_ID = "1134354122867482716";

// What each role may do lives in services/accessRoles.js; these names stay
// here too, for the code that always read them from this file.
const { PAGES, OPEN_PAGES, GRANTS, GRANT_BY_KEY, MEMBER_ROLES, PAGE_LABEL } = accessRoles;

/** Why a session ended, as the person who was signed out reads it. */
const END_REASONS = {
    replaced: "Your account signed in somewhere else.",
    logout: "You signed out.",
    kicked: "The owner signed you out.",
    removed: "Your panel access was removed.",
    role_lost: "You no longer have the Staff role.",
    left_guild: "You are no longer in the server.",
    discord_revoked: "The panel's access to your Discord account was revoked.",
    expired: "Your session expired.",
};

const httpError = (status, message, extra) => Object.assign(new Error(message), { status }, extra || {});
const now = () => Date.now();

// ── Storage ──────────────────────────────────────────────────────────────────

let made = null;
const conn = () => {
    const c = sharedStore.raw();
    if (made === c) return c;
    c.exec(`
        CREATE TABLE IF NOT EXISTS staff (
            user_id TEXT PRIMARY KEY,
            user_tag TEXT,
            avatar TEXT,                        -- Discord avatar hash
            perms TEXT NOT NULL DEFAULT '{}',   -- unused since roles (2026-12-20): pages were ticked per person
            grants TEXT NOT NULL DEFAULT '[]',  -- unused since roles, like perms (kept, not deleted)
            role TEXT NOT NULL DEFAULT 'staff', -- admin | staff (accessRoles.MEMBER_ROLES)
            note TEXT NOT NULL DEFAULT '',
            added_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            last_login_at INTEGER,
            roles TEXT,                         -- their role ids in the server (JSON), from the last role check
            roles_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS staff_sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            device TEXT,                        -- random id the browser keeps (new-device notice only)
            ip TEXT,
            ua TEXT,
            discord_token TEXT,                 -- their access token, AES-GCM (JSON), for the role re-check
            created_at INTEGER NOT NULL,
            last_seen_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            role_checked_at INTEGER NOT NULL,
            ended_at INTEGER,
            end_reason TEXT,                    -- a key of END_REASONS
            user_tag TEXT,                      -- their Discord name and avatar at login: a supporter
            avatar TEXT                         -- has no staff row to keep them in
        );
        CREATE INDEX IF NOT EXISTS staff_sessions_by_user ON staff_sessions(user_id, created_at);
        CREATE TABLE IF NOT EXISTS staff_audit (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            session_id TEXT,
            action TEXT NOT NULL,               -- login | logout | "POST /api/stock/products" …
            status INTEGER,
            ip TEXT,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS staff_audit_by_user ON staff_audit(user_id, id);
    `);
    // Tables made before the roles were kept (the Messages page works out each
    // person's channels from them).
    const cols = c.pragma("table_info(staff)").map((col) => col.name);
    if (!cols.includes("roles")) c.exec("ALTER TABLE staff ADD COLUMN roles TEXT");
    if (!cols.includes("roles_at")) c.exec("ALTER TABLE staff ADD COLUMN roles_at INTEGER");
    // …and before grants: nobody had one.
    if (!cols.includes("grants")) c.exec("ALTER TABLE staff ADD COLUMN grants TEXT NOT NULL DEFAULT '[]'");
    // …and before roles (2026-12-20): everyone there was staff (the user's choice —
    // their ticked pages give way to the Staff role's).
    if (!cols.includes("role")) c.exec("ALTER TABLE staff ADD COLUMN role TEXT NOT NULL DEFAULT 'staff'");
    const sessionCols = c.pragma("table_info(staff_sessions)").map((col) => col.name);
    if (!sessionCols.includes("user_tag")) c.exec("ALTER TABLE staff_sessions ADD COLUMN user_tag TEXT");
    if (!sessionCols.includes("avatar")) c.exec("ALTER TABLE staff_sessions ADD COLUMN avatar TEXT");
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
const seal = (text) => JSON.stringify(agentCrypto.encrypt(text, secret()));
const unseal = (json) => agentCrypto.decrypt(JSON.parse(json), secret());

// ── Settings ─────────────────────────────────────────────────────────────────

const rawSettings = () => ({
    clientId: "",
    secretEnc: null,
    redirectUri: "",
    guildId: DEFAULT_GUILD_ID,
    roleId: DEFAULT_ROLE_ID,
    ...(kvGet(SETTINGS) || {}),
});

const isConfigured = (s = rawSettings()) => !!(s.clientId && s.secretEnc && s.redirectUri && s.guildId && s.roleId);

/** What the page shows — the client secret never leaves the panel. */
const getSettings = () => {
    const s = rawSettings();
    return {
        clientId: s.clientId,
        hasSecret: !!s.secretEnc,
        redirectUri: s.redirectUri,
        guildId: s.guildId,
        roleId: s.roleId,
        configured: isConfigured(s),
    };
};

const SNOWFLAKE = /^\d{15,25}$/;

const setSettings = (patch = {}) => {
    const s = rawSettings();
    const next = { ...s };
    if (patch.clientId !== undefined) {
        const v = String(patch.clientId).trim();
        if (v && !SNOWFLAKE.test(v)) throw httpError(400, "The Client ID is the application's numeric ID");
        next.clientId = v;
    }
    // Empty = keep the stored one; it is never sent back to the browser.
    if (patch.clientSecret !== undefined && String(patch.clientSecret).trim()) {
        next.secretEnc = seal(String(patch.clientSecret).trim());
    }
    if (patch.redirectUri !== undefined) {
        const v = String(patch.redirectUri).trim();
        if (v) {
            let u;
            try { u = new URL(v); } catch { throw httpError(400, "The redirect URL is not a valid URL"); }
            if (u.protocol !== "https:") throw httpError(400, "The redirect URL must be https");
            if (u.pathname !== "/auth/discord/callback") throw httpError(400, "The redirect URL must end in /auth/discord/callback");
        }
        next.redirectUri = v;
    }
    for (const k of ["guildId", "roleId"]) {
        if (patch[k] === undefined) continue;
        const v = String(patch[k]).trim();
        if (!SNOWFLAKE.test(v)) throw httpError(400, `${k === "guildId" ? "Server" : "Role"} ID must be a Discord ID`);
        next[k] = v;
    }
    kvSet(SETTINGS, next);
    panelLog.add("owner", "Owner changed the staff Discord login settings");
    return getSettings();
};

// ── People ───────────────────────────────────────────────────────────────────

const who = (s) => `**${s?.userTag || s?.userId}**`;
const roleOfRow = (r) => (MEMBER_ROLES.includes(r?.role) ? r.role : "staff");

/** A row of the staff table (an admin or staff member), with their role's pages. */
const rowToStaff = (r) => {
    if (!r) return r;
    const role = roleOfRow(r);
    const { perms, grants } = accessRoles.of(role);
    return {
        userId: r.user_id,
        userTag: r.user_tag || null,
        avatar: r.avatar || null,
        role,
        perms,
        grants,
        note: r.note || "",
        addedAt: r.added_at,
        updatedAt: r.updated_at,
        lastLoginAt: r.last_login_at || null,
    };
};

/** An admin or staff member (the staff table) — supporters are not in it. */
const getStaff = (userId) => rowToStaff(conn().prepare("SELECT * FROM staff WHERE user_id = ?").get(String(userId)));

/** The supporter record, when they are an ACTIVE supporter (Supporters page) — else null. */
const activeSupporter = (userId) => {
    try {
        return require("./supporterService").get(String(userId), { active: true });
    } catch {
        return null; // not one, or gone
    }
};

/** Their name and avatar from their latest sign-in (a supporter has no staff row to keep them). */
const lastSeenAs = (userId) =>
    conn().prepare("SELECT user_tag, avatar, created_at FROM staff_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").get(String(userId));

/** An active supporter as a person who may sign in — the Supporter role's pages. */
const supporterPerson = (sup) => {
    const seen = lastSeenAs(sup.userId);
    const { perms, grants } = accessRoles.of("supporter");
    return {
        userId: sup.userId,
        userTag: sup.userTag || seen?.user_tag || null,
        avatar: seen?.avatar || null,
        role: "supporter",
        perms,
        grants,
        note: "",
        addedAt: sup.joinedAt,
        updatedAt: sup.updatedAt,
        lastLoginAt: seen?.created_at || null,
    };
};

/**
 * Whoever may sign in with this Discord ID, or null: an admin / staff member
 * (the staff table — that wins), else an active supporter.
 */
const getMember = (userId) => {
    const staff = getStaff(userId);
    if (staff) return staff;
    const sup = activeSupporter(userId);
    return sup ? supporterPerson(sup) : null;
};

const keepRoles = (userId, roles) =>
    conn().prepare("UPDATE staff SET roles = ?, roles_at = ? WHERE user_id = ?").run(JSON.stringify(roles || []), now(), String(userId));

/**
 * Their role ids in the server as of the last check (login, then every
 * ROLE_CHECK_MS while signed in): { roles, at } — or null before the first one.
 */
const rolesOf = (userId) => {
    const r = conn().prepare("SELECT roles, roles_at FROM staff WHERE user_id = ?").get(String(userId));
    if (!r?.roles) return null;
    try {
        return { roles: JSON.parse(r.roles), at: r.roles_at };
    } catch {
        return null;
    }
};

const activeSessionOf = (userId) =>
    conn()
        .prepare("SELECT * FROM staff_sessions WHERE user_id = ? AND ended_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1")
        .get(String(userId), now());

const onlineOf = (userId) => {
    const s = activeSessionOf(userId);
    return s ? { id: s.id, since: s.created_at, lastSeenAt: s.last_seen_at, ip: s.ip, ua: s.ua } : null;
};

/** Admins and staff (the people added by hand), with their session if signed in. */
const list = () =>
    conn()
        .prepare("SELECT * FROM staff ORDER BY added_at")
        .all()
        .map((r) => ({ ...rowToStaff(r), online: onlineOf(r.user_id) }));

/**
 * The active supporters as panel users (Panel Settings → Access) — those in
 * the staff table too are listed there, under their own role.
 */
const supporterList = () => {
    let sups = [];
    try {
        sups = require("./supporterService").list();
    } catch {
        /* the table is not there yet */
    }
    const members = new Set(conn().prepare("SELECT user_id FROM staff").pluck().all());
    return sups.filter((s) => !members.has(s.userId)).map((s) => ({ ...supporterPerson(s), online: onlineOf(s.userId) }));
};

const cleanRole = (role) => {
    if (!MEMBER_ROLES.includes(role)) throw httpError(400, "Pick a role: Admin or Staff (supporters come from the Supporters page)");
    return role;
};

const add = async ({ userId, role = "staff", note } = {}) => {
    const id = String(userId || "").trim();
    if (!SNOWFLAKE.test(id)) throw httpError(400, "Enter the person's Discord user ID");
    if (getStaff(id)) throw httpError(409, "This person already has panel access");
    const r = cleanRole(role);
    // Their name, when the panel's Discord bot can look it up; the login fills it in otherwise.
    let tag = null;
    try { tag = (await require("./discordBus").userTag(id)) || null; } catch { /* unknown user or bus down */ }
    const t = now();
    conn()
        .prepare("INSERT INTO staff (user_id, user_tag, role, note, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, tag, r, String(note || "").slice(0, 300), t, t);
    const added = getStaff(id);
    panelLog.add("owner", `Owner gave ${who(added)} (\`${id}\`) panel access as **${accessRoles.roleLabel(r)}**`);
    return added;
};

const update = (userId, { role, note } = {}) => {
    const cur = getStaff(userId);
    if (!cur) throw httpError(404, "Not an admin or staff member");
    const r = role !== undefined ? cleanRole(role) : cur.role;
    const n = note !== undefined ? String(note).slice(0, 300) : cur.note;
    conn().prepare("UPDATE staff SET role = ?, note = ?, updated_at = ? WHERE user_id = ?").run(r, n, now(), cur.userId);
    if (r !== cur.role) {
        panelLog.add("owner", `Owner made ${who(cur)} **${accessRoles.roleLabel(r)}** (was ${accessRoles.roleLabel(cur.role)})`);
    }
    return getStaff(cur.userId);
};

const remove = (userId) => {
    const cur = getStaff(userId);
    if (!cur) throw httpError(404, "Not an admin or staff member");
    endSessionsOf(cur.userId, "removed");
    conn().prepare("DELETE FROM staff WHERE user_id = ?").run(cur.userId);
    panelLog.add("owner", `Owner removed the panel access of ${who(cur)}`);
    return { removed: cur.userId };
};

// ── Sessions ─────────────────────────────────────────────────────────────────

const endSession = (id, reason) =>
    conn().prepare("UPDATE staff_sessions SET ended_at = ?, end_reason = ?, discord_token = NULL WHERE id = ? AND ended_at IS NULL").run(now(), reason, id).changes;

const endSessionsOf = (userId, reason, exceptId = null) =>
    conn()
        .prepare("UPDATE staff_sessions SET ended_at = ?, end_reason = ?, discord_token = NULL WHERE user_id = ? AND ended_at IS NULL AND id IS NOT ?")
        .run(now(), reason, String(userId), exceptId).changes;

const sessionToPublic = (r) => ({
    id: r.id,
    userId: r.user_id,
    ip: r.ip,
    ua: r.ua,
    device: r.device ? r.device.slice(0, 8) : null,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    expiresAt: r.expires_at,
    roleCheckedAt: r.role_checked_at,
    endedAt: r.ended_at || null,
    endReason: r.end_reason || null,
    active: !r.ended_at && r.expires_at > now(),
});

const sessions = ({ userId, limit = 50 } = {}) => {
    const n = Math.min(Math.max(parseInt(limit) || 50, 1), 200);
    const rows = userId
        ? conn().prepare("SELECT * FROM staff_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?").all(String(userId), n)
        : conn().prepare("SELECT * FROM staff_sessions ORDER BY created_at DESC LIMIT ?").all(n);
    return rows.map(sessionToPublic);
};

const kick = (sessionId) => {
    const r = conn().prepare("SELECT * FROM staff_sessions WHERE id = ?").get(String(sessionId));
    if (!r) throw httpError(404, "No such session");
    if (!endSession(r.id, "kicked")) throw httpError(409, "That session has already ended");
    audit({ userId: r.user_id, sessionId: r.id, action: "kicked by owner", log: { kind: "owner", text: `Owner signed ${who(nameOf(r.user_id))} out` } });
    return sessionToPublic(conn().prepare("SELECT * FROM staff_sessions WHERE id = ?").get(r.id));
};

/**
 * The person behind a token's (sub, sid) — admin, staff or supporter, with
 * their role's pages as of now — or a 401 saying why not. Runs on every
 * request — one indexed SELECT or two, plus a write at most once a minute for
 * "last seen". Someone taken off the staff table or the active supporters is
 * out on their next request.
 */
const authenticate = (userId, sessionId) => {
    const r = conn().prepare("SELECT * FROM staff_sessions WHERE id = ?").get(String(sessionId || ""));
    if (!r || r.user_id !== String(userId)) throw httpError(401, "Session not found — sign in again");
    if (r.ended_at) throw httpError(401, END_REASONS[r.end_reason] || "Session ended", { reason: r.end_reason });
    if (r.expires_at <= now()) {
        endSession(r.id, "expired");
        throw httpError(401, END_REASONS.expired, { reason: "expired" });
    }
    const staff = getMember(r.user_id);
    if (!staff) {
        endSession(r.id, "removed");
        throw httpError(401, END_REASONS.removed, { reason: "removed" });
    }
    if (now() - r.last_seen_at > TOUCH_EVERY_MS) {
        conn().prepare("UPDATE staff_sessions SET last_seen_at = ? WHERE id = ?").run(now(), r.id);
    }
    return { staff, session: { id: r.id, expiresAt: r.expires_at } };
};

/** May this staff member use `page` with this HTTP method? */
const can = (staff, page, method = "GET") => {
    const level = staff?.perms?.[page];
    if (!level) return false;
    return level === "edit" || ["GET", "HEAD", "OPTIONS"].includes(String(method).toUpperCase());
};

/**
 * Does this person's role hold `grant` (a key of GRANTS)? Never without its
 * page — at Edit, for a grant that changes things (accessRoles.GRANTS `edit`).
 */
const has = (staff, grant) => {
    const g = GRANT_BY_KEY[grant];
    if (!g || !staff?.grants?.includes(grant)) return false;
    const level = staff.perms?.[g.page];
    return g.edit ? level === "edit" : !!level;
};

/** Who an audit or panel log line names: anyone who signed in, even if gone since. */
const nameOf = (userId) => getMember(userId) || (() => {
    const seen = lastSeenAs(userId);
    return { userId: String(userId), userTag: seen?.user_tag || null };
})();

// ── Audit ────────────────────────────────────────────────────────────────────

let auditCount = 0;
/**
 * One row of the audit log, and its line in the panel log channel. `page`
 * names the page of a staff write; `log` replaces the default line
 * ({ kind, text }, or false for none).
 */
const audit = ({ userId, sessionId = null, action, status = null, ip = null, page = null, log = null }) => {
    conn()
        .prepare("INSERT INTO staff_audit (user_id, session_id, action, status, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(String(userId), sessionId, String(action).slice(0, 300), status, ip, now());
    if (++auditCount % 100 === 0) {
        conn().prepare("DELETE FROM staff_audit WHERE id <= (SELECT MAX(id) FROM staff_audit) - ?").run(AUDIT_KEEP);
    }
    if (log === false) return;
    if (log) return panelLog.add(log.kind, log.text);
    const name = who(nameOf(userId));
    const result = status == null ? "" : ` → ${status < 400 ? "✅" : "❌"} ${status}`;
    panelLog.add("staff", `${name}${page ? ` · ${PAGE_LABEL[page] || page}` : ""} · \`${String(action).slice(0, 200)}\`${result}`);
};

const auditLog = ({ userId, limit = 100, before } = {}) => {
    const n = Math.min(Math.max(parseInt(limit) || 100, 1), 500);
    const b = parseInt(before) || Number.MAX_SAFE_INTEGER;
    const rows = userId
        ? conn().prepare("SELECT * FROM staff_audit WHERE user_id = ? AND id < ? ORDER BY id DESC LIMIT ?").all(String(userId), b, n)
        : conn().prepare("SELECT * FROM staff_audit WHERE id < ? ORDER BY id DESC LIMIT ?").all(b, n);
    return rows.map((r) => ({ id: r.id, userId: r.user_id, sessionId: r.session_id, action: r.action, status: r.status, ip: r.ip, at: r.created_at }));
};

// ── Discord login ────────────────────────────────────────────────────────────

const sign = (text) => crypto.createHmac("sha256", secret()).update(`staff-oauth:${text}`).digest("base64url");

/** A fresh state for the authorize URL: random, timestamped, signed. */
const makeState = () => {
    const body = `${crypto.randomBytes(16).toString("base64url")}.${now()}`;
    return `${body}.${sign(body)}`;
};

const checkState = (state) => {
    const parts = String(state || "").split(".");
    if (parts.length !== 3) return false;
    const body = `${parts[0]}.${parts[1]}`;
    const want = Buffer.from(sign(body));
    const got = Buffer.from(parts[2]);
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return false;
    const at = Number(parts[1]);
    return Number.isFinite(at) && now() - at < STATE_TTL_MS && at <= now() + 60_000;
};

/** Where the Login page sends the browser. The browser keeps `state` to compare on return. */
const authorizeUrl = () => {
    const s = rawSettings();
    if (!isConfigured(s)) throw httpError(503, "Discord login is not set up on this panel yet");
    const state = makeState();
    const q = new URLSearchParams({
        client_id: s.clientId,
        response_type: "code",
        redirect_uri: s.redirectUri,
        scope: SCOPES,
        state,
        prompt: "none", // no consent screen again once they have agreed
    });
    return { url: `https://discord.com/oauth2/authorize?${q}`, state };
};

const discordGet = (path, accessToken) =>
    axios.get(`${DISCORD_API}${path}`, { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 10_000 });

/**
 * Their roles in the shop's server, or a reason they cannot have any:
 * { roles } | { gone: "left_guild" | "discord_revoked" }. Throws on anything
 * else (rate limit, Discord down) — the caller decides what that means.
 */
const memberOf = async (accessToken, guildId) => {
    try {
        const { data } = await discordGet(`/users/@me/guilds/${guildId}/member`, accessToken);
        return { roles: Array.isArray(data?.roles) ? data.roles : [] };
    } catch (err) {
        const st = err.response?.status;
        if (st === 404) return { gone: "left_guild" };
        if (st === 401) return { gone: "discord_revoked" };
        throw err;
    }
};

/**
 * What a role needs on Discord, from memberOf(): null when it is fine, or the
 * END_REASONS key that keeps them out. Admins need nothing (the shop's owners);
 * staff the Staff role; supporters only to be in the server. A revoked token
 * stops anyone — the panel can no longer check them.
 */
const discordGate = (role, member, roleId) => {
    if (member.gone === "discord_revoked") return "discord_revoked";
    if (role === "admin") return null;
    if (member.gone) return member.gone;
    if (role === "staff" && !member.roles.includes(roleId)) return "role_lost";
    return null;
};

const avatarOf = (u) => u?.avatar || null;
const tagOf = (u) => (u?.discriminator && u.discriminator !== "0" ? `${u.username}#${u.discriminator}` : u?.username || null);

/**
 * Finish a Discord login: code → their identity → checks → a session.
 * Returns { token, staff, expiresAt }.
 */
const login = async ({ code, state, device, ip, ua }) => {
    const s = rawSettings();
    if (!isConfigured(s)) throw httpError(503, "Discord login is not set up on this panel yet");
    if (!checkState(state)) throw httpError(400, "This sign-in link is invalid or too old — try again");
    if (!code || typeof code !== "string") throw httpError(400, "Discord did not send a sign-in code");

    let tokenSet;
    try {
        const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: s.redirectUri });
        const { data } = await axios.post(`${DISCORD_API}/oauth2/token`, body.toString(), {
            auth: { username: s.clientId, password: unseal(s.secretEnc) },
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            timeout: 10_000,
        });
        tokenSet = data;
    } catch (err) {
        const d = err.response?.data;
        if (d?.error === "invalid_grant") throw httpError(400, "This sign-in code was already used or has expired — try again");
        if (d?.error === "invalid_client") throw httpError(502, "Discord refused the panel's Client ID / Secret — check them under Panel Settings → Access");
        throw httpError(502, `Discord sign-in failed: ${d?.error_description || d?.error || err.message}`);
    }
    const scopes = String(tokenSet.scope || "").split(" ");
    if (!scopes.includes("identify") || !scopes.includes("guilds.members.read")) {
        throw httpError(400, "Discord did not grant the permissions the panel needs — try again and accept them");
    }

    let me;
    try {
        me = (await discordGet("/users/@me", tokenSet.access_token)).data;
    } catch (err) {
        throw httpError(502, `Could not read your Discord account: ${err.message}`);
    }
    // An admin / staff member, or an active supporter — the staff table wins.
    const staff = getMember(me.id);
    if (!staff) throw httpError(403, "This Discord account has no access to the panel");

    let member;
    try {
        member = await memberOf(tokenSet.access_token, s.guildId);
    } catch (err) {
        throw httpError(502, `Could not check your roles on Discord: ${err.message}`);
    }
    const refused = discordGate(staff.role, member, s.roleId);
    if (refused === "discord_revoked") throw httpError(403, "Discord refused the role check — try again");
    if (refused === "left_guild") {
        throw httpError(403, staff.role === "supporter" ? "You are not in the shop's server — supporters need to be in it to use the panel" : "You are not in the server — panel access needs the Staff role there");
    }
    if (refused === "role_lost") throw httpError(403, "Panel access needs the Staff role in the server");

    const dev = /^[A-Za-z0-9_-]{8,64}$/.test(String(device || "")) ? String(device) : null;
    const seenDevice = dev && conn().prepare("SELECT 1 FROM staff_sessions WHERE user_id = ? AND device = ? LIMIT 1").get(staff.userId, dev);

    const id = crypto.randomBytes(18).toString("base64url");
    const t = now();
    const expiresAt = t + SESSION_TTL_MS;
    const replaced = endSessionsOf(staff.userId, "replaced");
    conn()
        .prepare(`INSERT INTO staff_sessions (id, user_id, device, ip, ua, discord_token, created_at, last_seen_at, expires_at, role_checked_at, user_tag, avatar)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, staff.userId, dev, ip || null, String(ua || "").slice(0, 300) || null, seal(tokenSet.access_token), t, t, expiresAt, t, tagOf(me) || staff.userTag, avatarOf(me));
    // A supporter has no staff row: their name and avatar live on the session.
    conn()
        .prepare("UPDATE staff SET user_tag = ?, avatar = ?, last_login_at = ? WHERE user_id = ?")
        .run(tagOf(me) || staff.userTag, avatarOf(me), t, staff.userId);
    keepRoles(staff.userId, member.roles || []);
    const ended = replaced ? `ended ${replaced} other session${replaced > 1 ? "s" : ""}` : "";
    audit({
        userId: staff.userId,
        sessionId: id,
        action: ended ? `login (${ended})` : "login",
        ip,
        log: {
            kind: "staff",
            text: [
                `**${tagOf(me) || staff.userTag || staff.userId}** signed in as ${accessRoles.roleLabel(staff.role)}`,
                !seenDevice && "🆕 **new device**",
                ip && `IP ${ip}`,
                ended,
                ua && `\`${String(ua).slice(0, 120)}\``,
            ]
                .filter(Boolean)
                .join(" · "),
        },
    });

    const token = jwt.sign({ kind: "staff", sub: staff.userId, sid: id }, secret(), { expiresIn: Math.floor(SESSION_TTL_MS / 1000) });
    return { token, staff: getMember(staff.userId), expiresAt };
};

const logout = (sessionId) => {
    const r = conn().prepare("SELECT user_id FROM staff_sessions WHERE id = ?").get(String(sessionId || ""));
    if (r && endSession(sessionId, "logout")) {
        audit({ userId: r.user_id, sessionId, action: "logout", log: { kind: "staff", text: `${who(nameOf(r.user_id))} signed out` } });
    }
};

// ── Role re-check ────────────────────────────────────────────────────────────

let sweeping = false;
const sweep = async () => {
    if (sweeping) return;
    sweeping = true;
    try {
        const s = rawSettings();
        const t = now();
        const expired = conn().prepare("UPDATE staff_sessions SET ended_at = ?, end_reason = 'expired', discord_token = NULL WHERE ended_at IS NULL AND expires_at <= ?").run(t, t);
        if (expired.changes) console.log(`[Staff] ${expired.changes} session(s) expired`);
        conn().prepare("DELETE FROM staff_sessions WHERE ended_at IS NOT NULL AND ended_at < ?").run(t - SESSIONS_KEEP_DAYS * 86_400_000);

        const due = conn().prepare("SELECT * FROM staff_sessions WHERE ended_at IS NULL AND role_checked_at < ?").all(t - ROLE_CHECK_MS);
        for (const r of due) {
            let member;
            try {
                member = await memberOf(unseal(r.discord_token), s.guildId);
            } catch (err) {
                // Discord down or rate-limited: keep them in, try again next sweep.
                console.warn(`[Staff] Role check for ${r.user_id} failed: ${err.message}`);
                continue;
            }
            // Gone from the staff table and the supporters: authenticate() ends it on their next request.
            const person = getMember(r.user_id);
            const reason = person ? discordGate(person.role, member, s.roleId) : null;
            if (reason) {
                endSession(r.id, reason);
                audit({
                    userId: r.user_id,
                    sessionId: r.id,
                    action: `signed out: ${reason}`,
                    log: { kind: "staff", text: `${who(nameOf(r.user_id))} signed out — ${END_REASONS[reason]}` },
                });
                console.log(`[Staff] Session of ${r.user_id} ended: ${reason}`);
            } else {
                conn().prepare("UPDATE staff_sessions SET role_checked_at = ? WHERE id = ?").run(now(), r.id);
                keepRoles(r.user_id, member.roles || []);
            }
        }
    } finally {
        sweeping = false;
    }
};

const status = () => ({ ...getSettings(), staff: conn().prepare("SELECT COUNT(*) AS c FROM staff").get().c, online: list().filter((x) => x.online).length + supporterList().filter((x) => x.online).length });

const start = () => {
    conn();
    setInterval(lifecycle.guard(() => sweep().catch((e) => console.error("[Staff] Sweep failed:", e.message))), SWEEP_EVERY_MS);
    console.log("[Staff] Staff access service started");
};

module.exports = {
    PAGES,
    OPEN_PAGES,
    GRANTS,
    ROLES: accessRoles.ROLES,
    END_REASONS,
    SESSION_TTL_MS,
    getSettings,
    setSettings,
    isConfigured: () => isConfigured(),
    list,
    supporterList,
    getStaff,
    getMember,
    rolesOf,
    add,
    update,
    remove,
    sessions,
    kick,
    authenticate,
    can,
    has,
    audit,
    auditLog,
    authorizeUrl,
    login,
    logout,
    status,
    sweep,
    start,
    // for tests
    _checkState: checkState,
    _makeState: makeState,
};

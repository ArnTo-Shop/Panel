const jwt = require("jsonwebtoken");
const staffService = require("../services/staffService");
const ownerAccess = require("../services/ownerAccess");
const cliAccess = require("../services/cliAccess");
const panelLog = require("../services/panelLog");

/**
 * Who is calling, and may they?
 *
 * Two kinds of token, both signed with JWT_SECRET:
 *   owner  { username }                 the .env account (routes/auth.js /login);
 *                                       counts only with an approved device's
 *                                       cookie (services/ownerAccess.js), on
 *                                       every call
 *   staff  { kind: "staff", sub, sid }  a Discord login (services/staffService.js);
 *                                       sid must still be a live session row
 * and one that is not a JWT:
 *   bpc_…  a CLI access key (services/cliAccess.js), allowed on Discord: it IS
 *          the owner (req.auth.kind "owner", with `cli` set) but needs no
 *          device. Every write it makes goes to the panel log (auditCli).
 *
 * Deny by default: `authMiddleware` lets the OWNER through and nobody else.
 * Only the mounts that name a page with `pageAuth(page)` let staff in, and only
 * with that page in their permissions — "view" for GET, "edit" for the rest.
 * `signedInAuth(page)` is the one exception: a page EVERY signed-in user has,
 * whatever they were given (Tools — the user's choice, 2026-12-20).
 * A route someone forgets to classify therefore stays owner-only. The terminal
 * WebSocket and the bot log routes, which read the token themselves, use
 * isOwnerToken().
 *
 * Expected header:  Authorization: Bearer <token>   (or ?token= for SSE/downloads)
 *
 * Every 401 from here carries `code: AUTH_REQUIRED`. That code is the ONLY
 * thing the browser treats as "your session died, go to /login" — see the
 * response interceptor in client/src/api/client.js. Staff 401s also carry
 * `reason` (a key of staffService.END_REASONS) so the login page can say why.
 *
 * The distinction matters because 401 is overloaded: a route that resolves a
 * Discord token the admin pasted also answers 401 when THAT token is dead
 * (questService.startAccount, questMonthly.activate). Before this code existed,
 * pasting a dead token into "Add account manually" logged the admin out of the
 * panel — two different auth domains collapsed onto one status number.
 */
const AUTH_REQUIRED = "AUTH_REQUIRED";
const FORBIDDEN = "FORBIDDEN";
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

const tokenOf = (req) => {
    const authHeader = req.headers["authorization"];
    // Fallback to query param for cases where headers aren't possible (downloads, SSE)
    return (authHeader && authHeader.split(" ")[1]) || req.query?.token || null;
};

/**
 * The browser's address: nginx in front of the panel sets X-Real-IP. The
 * agent's gateway (127.0.0.1:4201) is local too, but it passes the caller's
 * own headers on — an X-Real-IP through it is whatever a process on that
 * machine chose to send, and ADMIN_ALLOWED_IPS let the owner in by IP.
 */
const clientIp = (req) => {
    const peer = req.socket?.remoteAddress || "";
    const local = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
    return (local && !req.headers["x-panel-gateway"] && req.headers["x-real-ip"]) || peer || null;
};

const unauthorized = (message, reason) => Object.assign(new Error(message), { status: 401, reason });

/** The owner's token on a device that is not approved: sign in again (and Allow it on Discord). */
const DEVICE_NOT_APPROVED = "device_not_approved";
/** A CLI key that is not (or no longer) on the list. */
const CLI_KEY_INVALID = "cli_key_invalid";

/** What ownerAccess.allowed() looks at: the browser's device key and where it is. */
const ownerFrom = (req) => ({ ip: clientIp(req), device: ownerAccess.deviceOf(req) });

/**
 * { kind: "owner", username } | { kind: "staff", staff, session } —
 * or throws a 401 error (with `reason` when a staff session ended).
 */
const identify = (token) => {
    if (!token) throw unauthorized("Access denied: no token provided");
    if (cliAccess.isKey(token)) {
        if (!cliAccess.isLoaded()) throw Object.assign(new Error("The panel is starting — try again in a moment"), { status: 503, code: "PANEL_STARTING" });
        const k = cliAccess.verify(token);
        if (!k) throw unauthorized("Access denied: this CLI key is unknown, revoked or expired — ask for a new one (panel-cli login)", CLI_KEY_INVALID);
        return { kind: "owner", username: process.env.ADMIN_USERNAME || "owner", cli: { id: k.id, name: k.name, expiresAt: k.expiresAt } };
    }
    let decoded;
    try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
        throw unauthorized("Access denied: invalid or expired token");
    }
    if (decoded.kind === "staff") {
        try {
            const { staff, session } = staffService.authenticate(decoded.sub, decoded.sid);
            return { kind: "staff", staff, session };
        } catch (err) {
            throw unauthorized(err.message, err.reason);
        }
    }
    if (decoded.kind || typeof decoded.username !== "string") throw unauthorized("Access denied: invalid token");
    return { kind: "owner", username: decoded.username };
};

/**
 * identify() for a request: the token, and for the owner the device it comes
 * from. Throws the 401 — or a 503 while the approved devices are still
 * loading (a restart must not sign the owner out).
 */
const authenticate = (req) => {
    const who = identify(tokenOf(req));
    if (who.kind !== "owner") return who;
    if (who.cli) {
        cliAccess.used(who.cli.id, clientIp(req));
        return who;
    }
    if (!ownerAccess.isLoaded()) throw Object.assign(new Error("The panel is starting — try again in a moment"), { status: 503, code: "PANEL_STARTING" });
    if (!ownerAccess.allowed(ownerFrom(req))) throw unauthorized("This device is not approved for the owner account — sign in again", DEVICE_NOT_APPROVED);
    return who;
};

const deny401 = (res, err) =>
    err.status === 503
        ? res.status(503).json({ error: err.message, code: err.code })
        : res.status(401).json({ error: err.message, code: AUTH_REQUIRED, ...(err.reason ? { reason: err.reason } : {}) });

/**
 * A CLI key's writes go to the panel log: the key acts with no one at a
 * browser, so the owner reads afterwards what it changed. Reads are not
 * logged (they would drown the log); the key's first use and every new IP are
 * (services/cliAccess.js used()).
 */
const auditCli = (req, res, who) => {
    if (!who.cli || READS.has(req.method)) return;
    const action = `${req.method} ${req.originalUrl.split("?")[0]}`;
    res.on("finish", () => panelLog.add("owner", `CLI **${who.cli.name}** · \`${action}\` → ${res.statusCode}`));
};

/** Owner only. */
const authMiddleware = (req, res, next) => {
    let who;
    try {
        who = authenticate(req);
    } catch (err) {
        return deny401(res, err);
    }
    if (who.kind !== "owner") {
        return res.status(403).json({ error: "Only the panel owner can do this", code: FORBIDDEN });
    }
    req.auth = who;
    auditCli(req, res, who);
    next();
};

/** A staff write, into the audit log (and its line in the panel log) once it is answered. */
const auditStaff = (req, res, who, page) => {
    if (READS.has(req.method)) return;
    const action = `${req.method} ${req.originalUrl.split("?")[0]}`;
    const ip = clientIp(req);
    res.on("finish", () => {
        try {
            staffService.audit({ userId: who.staff.userId, sessionId: who.session.id, action, status: res.statusCode, ip, page });
        } catch (err) {
            console.error(`[Staff] Audit write failed: ${err.message}`);
        }
    });
};

/** The owner, or staff holding `page` ("view" covers reads, "edit" everything). Staff writes are audited. */
const pageAuth = (page) => (req, res, next) => {
    let who;
    try {
        who = authenticate(req);
    } catch (err) {
        return deny401(res, err);
    }
    req.auth = who;
    if (who.kind === "owner") {
        auditCli(req, res, who);
        return next();
    }

    if (!staffService.can(who.staff, page, req.method)) {
        const viewOnly = who.staff.perms[page] === "view";
        return res.status(403).json({
            error: viewOnly ? "You can only view this page" : "You have no access to this page",
            code: FORBIDDEN,
        });
    }
    auditStaff(req, res, who, page);
    next();
};

/**
 * Anyone signed in — the owner, and every staff member whatever pages they
 * hold, none included. For a page that is open to everyone who can use the
 * panel (staffService.OPEN_PAGES: Tools). Staff writes are audited under `page`.
 * What such a page shows of the owner's own data stays the owner's: the route
 * looks at req.auth.kind for that part.
 */
const signedInAuth = (page) => (req, res, next) => {
    let who;
    try {
        who = authenticate(req);
    } catch (err) {
        return deny401(res, err);
    }
    req.auth = who;
    if (who.kind === "owner") auditCli(req, res, who);
    else auditStaff(req, res, who, page);
    next();
};

/**
 * May whoever pageAuth let in see the part of the page `grant` covers
 * (staffService.GRANTS)? The owner always; staff only when it was ticked.
 * The route leaves that part out of its response otherwise.
 */
const hasGrant = (auth, grant) => auth?.kind === "owner" || (auth?.kind === "staff" && staffService.has(auth.staff, grant));

/**
 * After pageAuth: a route that only a role holding `grant` may use (Delete
 * orders, Delete sellers…) — the owner always. `what` finishes the 403's
 * sentence: "You may not <what>".
 */
const grantAuth = (grant, what) => (req, res, next) => {
    if (hasGrant(req.auth, grant)) return next();
    res.status(403).json({ error: `You may not ${what}`, code: FORBIDDEN });
};

/**
 * For code that reads the token itself (terminal WebSocket, bot logs): the
 * owner — on an approved device, or with a CLI key — or null. `req` is
 * required — without it, no.
 */
const ownerOf = (token, req) => {
    if (!req) return null;
    try {
        const who = identify(token);
        if (who.kind !== "owner") return null;
        if (who.cli) {
            cliAccess.used(who.cli.id, clientIp(req));
            return who;
        }
        return ownerAccess.isLoaded() && ownerAccess.allowed(ownerFrom(req)) ? who : null;
    } catch {
        return null;
    }
};

/** ownerOf(), yes or no. */
const isOwnerToken = (token, req) => !!ownerOf(token, req);

module.exports = {
    authMiddleware,
    pageAuth,
    signedInAuth,
    hasGrant,
    grantAuth,
    identify,
    authenticate,
    ownerOf,
    isOwnerToken,
    tokenOf,
    clientIp,
    AUTH_REQUIRED,
    FORBIDDEN,
    DEVICE_NOT_APPROVED,
    CLI_KEY_INVALID,
};

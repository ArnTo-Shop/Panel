const express = require("express");
const staffService = require("../services/staffService");
const accessRoles = require("../services/accessRoles");

// User information (/me) — the signed-in person's own page, and everyone's
// landing page after signing in (user, 2026-12-20). Open to all signed in:
// mounted with signedInAuth("me") in server/index.js. It shows only what is
// about the person asking — never anyone else's — so there is nothing to give.
//
//   GET /   who they are, their role and what it lets them do, their sessions
//           and recent actions; for someone on the Supporters page also their
//           own salary: balance, history and the account they are paid to
//           (theirs to see whatever their role, read-only here).

const router = express.Router();

const SESSIONS = 20;
const ACTIVITY = 30;
const LEDGER = 100;

const sellerNames = () => {
    try {
        return require("../services/ticketMenuService").get().sellers.map((s) => ({ id: s.id, name: s.name }));
    } catch {
        return []; // no ticket menus yet
    }
};

/** Their own supporter record and salary history, or null when they never were one. */
const supporterOf = (userId) => {
    const supporters = require("../services/supporterService");
    let record;
    try {
        record = supporters.get(userId);
    } catch {
        return null;
    }
    return { ...record, entries: supporters.ledger({ userId, limit: LEDGER }) };
};

/** The role's pages as a list in the table's order, each with its level. */
const pagesOf = (perms) => accessRoles.PAGES.filter((p) => perms[p.key]).map((p) => ({ key: p.key, label: p.label, section: p.section, level: perms[p.key] }));
const grantsOf = (keys) => accessRoles.GRANTS.filter((g) => keys.includes(g.key)).map((g) => ({ key: g.key, label: g.label, page: g.page }));

router.get("/", (req, res, next) => {
    try {
        const a = req.auth;
        const openPages = accessRoles.OPEN_PAGES;
        if (a.kind === "owner") {
            const all = Object.fromEntries(accessRoles.PAGES.map((p) => [p.key, "edit"]));
            return res.json({
                role: "owner",
                roleLabel: "Owner",
                username: a.username,
                cli: a.cli ? { name: a.cli.name || null, expiresAt: a.cli.expiresAt || null } : null,
                everything: true,
                pages: pagesOf(all),
                grants: grantsOf(accessRoles.GRANTS.map((g) => g.key)),
                openPages,
                sessions: [],
                activity: [],
                supporter: null,
                sellers: [],
            });
        }
        const s = a.staff;
        const supporter = supporterOf(s.userId);
        res.json({
            role: s.role,
            roleLabel: accessRoles.roleLabel(s.role),
            username: s.userTag || s.userId,
            userId: s.userId,
            avatar: s.avatar,
            addedAt: s.role === "supporter" ? null : s.addedAt,
            lastLoginAt: s.lastLoginAt,
            everything: false,
            pages: pagesOf(s.perms),
            grants: grantsOf(s.grants),
            openPages,
            sessionId: a.session.id,
            sessions: staffService.sessions({ userId: s.userId, limit: SESSIONS }),
            activity: staffService.auditLog({ userId: s.userId, limit: ACTIVITY }),
            supporter,
            sellers: supporter ? sellerNames() : [],
        });
    } catch (err) {
        next(err);
    }
});

module.exports = router;

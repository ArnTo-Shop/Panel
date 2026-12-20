const express = require("express");
const staffService = require("../services/staffService");
const accessRoles = require("../services/accessRoles");

// Panel access (services/staffService.js + services/accessRoles.js) — the
// owner's page, Panel Settings → Access. Mounted with authMiddleware: nobody
// signed in with Discord reaches these.
//
//   GET    /                      { staff, supporters, roles, table, defaults, pages, openPages, grants, settings }
//                                 staff = admins + staff (added by hand), supporters = active
//                                 supporters who are not in the staff table
//   PUT    /settings              { clientId, clientSecret, redirectUri, guildId, roleId }
//   PUT    /roles/:role           { perms?: { page: none|view|edit }, grants?: { key: bool } }
//   POST   /roles/:role/reset     back to the design's defaults
//   POST   /                      { userId, role: admin|staff, note }
//   PUT    /:userId               { role?, note? }
//   DELETE /:userId               removes them and ends their session
//   GET    /sessions?userId=      newest first
//   DELETE /sessions/:id          signs that session out
//   GET    /audit?userId=&before= what they did, newest first

const router = express.Router();

const handle = (fn) => async (req, res) => {
    try {
        res.json(await fn(req));
    } catch (err) {
        if (!err.status || err.status >= 500) console.error(`[Staff] ${req.method} ${req.originalUrl}: ${err.message}`);
        res.status(err.status || 500).json({ error: err.message });
    }
};

router.get(
    "/",
    handle(() => ({
        staff: staffService.list(),
        supporters: staffService.supporterList(),
        roles: accessRoles.ROLES,
        table: accessRoles.table(),
        defaults: accessRoles.defaults(),
        pages: accessRoles.PAGES,
        openPages: accessRoles.OPEN_PAGES,
        grants: accessRoles.GRANTS,
        settings: staffService.getSettings(),
    })),
);
router.put("/settings", handle((req) => staffService.setSettings(req.body || {})));
router.put("/roles/:role", handle((req) => accessRoles.setRole(req.params.role, req.body || {})));
router.post("/roles/:role/reset", handle((req) => accessRoles.resetRole(req.params.role)));
router.get("/sessions", handle((req) => staffService.sessions({ userId: req.query.userId, limit: req.query.limit })));
router.delete("/sessions/:id", handle((req) => staffService.kick(req.params.id)));
router.get("/audit", handle((req) => staffService.auditLog({ userId: req.query.userId, limit: req.query.limit, before: req.query.before })));
router.post("/", handle((req) => staffService.add(req.body || {})));
router.put("/:userId", handle((req) => staffService.update(req.params.userId, req.body || {})));
router.delete("/:userId", handle((req) => staffService.remove(req.params.userId)));

module.exports = router;

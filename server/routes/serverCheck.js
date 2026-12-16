const express = require("express");
const db = require("../db");
const serverCheck = require("../services/serverCheckService");

// Server Check (services/serverCheckService.js), three routers:
//
//   /api/server-check                  the Server Check page (pageAuth("serverCheck"))
//     GET    /                         { settings, ownerName, links }
//     POST   /:userId/check            ask Discord now for their owned servers
//     DELETE /:userId                  unlink (revokes the token at Discord)
//     PUT    /settings                 { clientId, clientSecret, redirectUri } — OWNER ONLY
//     POST   /settings/release         let another project's key take the bot routes — OWNER ONLY
//
//   /api/external/server-check         ArnTo-assistant (apiKeyMiddleware, owning project only).
//                                      Only the bot reads these answers: `error` is the
//                                      Vietnamese sentence it shows (CLAUDE.md rule 29).
//     POST   /check                    { actorId, userId, userName, guildId, channelId }
//     POST   /unlink                   { actorId, actorTag, userId }
//
//   /api/public/server-check           arnto-link, the Vercel function Discord sends people to
//     POST   /callback                 { code, state } → { redirect } | { error, message }
//                                      `message` is the Vietnamese sentence the person sees.

const fail = (res, next, err, { vi = false } = {}) => {
    if (!err.status) return next(err);
    res.status(err.status).json({ error: vi ? err.vi || err.message : err.message, code: err.code });
};

// ── The page ─────────────────────────────────────────────────────────────────

const panel = express.Router();

const ownerOnly = (req, res, next) => {
    if (req.auth?.kind !== "owner") return res.status(403).json({ error: "Only the panel owner can change the Server Check settings", code: "FORBIDDEN" });
    next();
};

panel.get("/", async (req, res, next) => {
    try {
        const settings = serverCheck.getSettings();
        const bot = settings.owner ? await db.findOne("bots", { _id: settings.owner }).catch(() => null) : null;
        const isOwner = req.auth?.kind === "owner";
        res.json({
            // Staff see whether it works, not how it is set up.
            settings: isOwner ? settings : { configured: settings.configured },
            ownerName: isOwner ? bot?.name || null : undefined,
            links: serverCheck.list(),
        });
    } catch (err) {
        fail(res, next, err);
    }
});

panel.post("/:userId/check", async (req, res, next) => {
    try {
        res.json(await serverCheck.recheck(req.params.userId));
    } catch (err) {
        fail(res, next, err);
    }
});

panel.delete("/:userId", async (req, res, next) => {
    try {
        const a = req.auth;
        const by = a?.kind === "staff" ? `${a.staff.userTag || a.staff.userId} on the panel` : "Owner";
        res.json(await serverCheck.unlink(req.params.userId, by));
    } catch (err) {
        fail(res, next, err);
    }
});

panel.put("/settings", ownerOnly, (req, res, next) => {
    try {
        res.json(serverCheck.setSettings(req.body || {}));
    } catch (err) {
        fail(res, next, err);
    }
});

panel.post("/settings/release", ownerOnly, (req, res, next) => {
    try {
        res.json(serverCheck.releaseOwner());
    } catch (err) {
        fail(res, next, err);
    }
});

// ── The bot ──────────────────────────────────────────────────────────────────

const external = express.Router();

external.use((req, res, next) => {
    try {
        serverCheck.claim(req.apiCaller?.botId);
        next();
    } catch (err) {
        fail(res, next, err, { vi: true });
    }
});

external.post("/check", async (req, res, next) => {
    try {
        res.json(await serverCheck.check(req.body || {}));
    } catch (err) {
        fail(res, next, err, { vi: true });
    }
});

external.post("/unlink", async (req, res, next) => {
    try {
        res.json(await serverCheck.unlinkFromBot(req.body || {}));
    } catch (err) {
        fail(res, next, err, { vi: true });
    }
});

// ── The callback (no login: the state is signed, the code needs our secret) ──

const publicRouter = express.Router();

publicRouter.post("/callback", async (req, res) => {
    try {
        res.json(await serverCheck.callback(req.body || {}));
    } catch (err) {
        const status = err.status || 500;
        if (!err.status) console.error("[server-check] callback failed:", err.message);
        res.status(status).json({ error: err.status ? err.message : "Internal error", message: err.vi || "Có lỗi khi liên kết, thử lại sau." });
    }
});

module.exports = { panel, external, public: publicRouter };

const express = require("express");
const router = express.Router();
const questService = require("../services/questService");
const questMonthly = require("../services/questMonthly");
const { orderArg, ordersArg } = require("../services/autoShopOrders");

// Mounted at /api/external/quests behind apiKeyMiddleware (PANEL_API_KEY or a
// project key). This is how ArnTo-Auto delegates quest execution to the panel: it
// keeps payment, the panel runs the quests and webhooks events back. A webhook
// registered with a project key belongs to that project (callbackService).
// Errors answer `err.vi` when there is one: arnto-auto shows the text to the buyer
// in Vietnamese, while `err.message` is the English the panel's own pages show.

/** POST /preview { token, userAgent? } — resolve + list available quests */
router.post("/preview", async (req, res, next) => {
    try {
        const { token, userAgent } = req.body || {};
        if (!token) return res.status(400).json({ error: "token required" });
        res.json(await questService.previewToken(token, userAgent ?? null));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.vi ?? err.message });
        next(err);
    }
});

/**
 * POST /start { token, userAgent?, mode, selectedQuestIds, webhookUrl, ref, order? }
 * Start (or update) running quests for an account. `userAgent` (optional) is the
 * account's own Discord client UA, used in place of the built-in one so the token
 * survives longer; blank falls back to the built-in UA. `webhookUrl` receives quest
 * events (quest_start/quest_done/status/removed) with the opaque `ref` echoed back.
 * `order` { id, price, reseller? }: the payment this run is for — it goes into the
 * shop's books at that price (services/autoShopOrders.js).
 */
router.post("/start", async (req, res, next) => {
    try {
        const { token, userAgent, mode, selectedQuestIds, webhookUrl, ref } = req.body || {};
        if (!token) return res.status(400).json({ error: "token required" });
        const order = orderArg(req.body?.order);
        res.status(201).json(
            await questService.startAccount({
                token,
                userAgent: userAgent ?? null,
                mode,
                selectedQuestIds,
                webhookUrl,
                webhookBotId: req.apiCaller?.botId ?? null,
                ref,
                order,
            }),
        );
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.vi ?? err.message });
        next(err);
    }
});

/** GET / — accounts (per-quest + monthly), optional ?ref=<userId> filter. Used by
 *  arnto-auto's /status. */
router.get("/", async (req, res, next) => {
    try {
        const ref = req.query.ref ? String(req.query.ref) : null;
        let single = await questService.listAccounts();
        let monthly = await questMonthly.list();
        if (ref) {
            single = single.filter((a) => String(a.ref) === ref);
            monthly = monthly.filter((a) => String(a.ref) === ref);
        }
        res.json({ single, monthly });
    } catch (err) {
        next(err);
    }
});

/**
 * POST /monthly { token, userAgent?, months, ref, webhookUrl, expiresAt?, order?, orders? } —
 * activate/extend a monthly plan. `userAgent` as in /start. `expiresAt` moves in a plan
 * arnto-auto had to run itself (months is then ignored; the time left until expiresAt is
 * added instead). `order` as in /start. `orders` = the payments made for a plan while
 * arnto-auto ran it, sent with the move (autoShopOrders.ordersArg). The answer's
 * `ordersBooked` says how many of them the shop's books now hold.
 */
router.post("/monthly", async (req, res, next) => {
    try {
        const { token, userAgent, months, ref, webhookUrl, expiresAt } = req.body || {};
        if (!token) return res.status(400).json({ error: "token required" });
        const order = orderArg(req.body?.order);
        const orders = ordersArg(req.body?.orders);
        res.status(201).json(
            await questMonthly.activate({ token, userAgent: userAgent ?? null, months, ref, webhookUrl, expiresAt, order, orders, webhookBotId: req.apiCaller?.botId ?? null }),
        );
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.vi ?? err.message });
        next(err);
    }
});

/** GET /:accountId — status + live quests */
router.get("/:accountId", async (req, res, next) => {
    try {
        const acc = await questService.getAccount(req.params.accountId);
        if (!acc) return res.status(404).json({ error: "not found" });
        res.json(acc);
    } catch (err) {
        next(err);
    }
});

/** POST /:accountId/stop */
router.post("/:accountId/stop", async (req, res, next) => {
    try {
        await questService.stopAccount(req.params.accountId);
        res.json({ ok: true });
    } catch (err) {
        next(err);
    }
});

/** DELETE /:accountId */
router.delete("/:accountId", async (req, res, next) => {
    try {
        await questService.removeAccount(req.params.accountId);
        res.json({ ok: true });
    } catch (err) {
        next(err);
    }
});

module.exports = router;

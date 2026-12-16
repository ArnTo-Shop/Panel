const express = require("express");
const router = express.Router();
const questService = require("../services/questService");
const questMonthly = require("../services/questMonthly");
const questSettings = require("../services/questSettings");
const discordBus = require("../services/discordBus");
const { englishErrors, englishJson } = require("../services/legacyText");

// Mounted behind authMiddleware (see index.js). Discord Quest runner —
// standalone (does NOT talk to the ArnTo-Auto bot).

// Records saved before the panel went English still hold Vietnamese errors — the
// page shows them translated (services/legacyText.js). Data is left as it is.
router.use(englishJson);

// "Add time" tops up / comps a plan for free — not something a staff edit grant covers.
const ownerOnly = (req, res, next) =>
    req.auth?.kind === "owner"
        ? next()
        : res.status(403).json({ error: "Only the owner can add time by hand" });

// Per-quest accounts + monthly subscribers, normalized into one list for the UI.
async function combinedList() {
    const single = await questService.listAccounts();
    const monthly = (await questMonthly.list()).map((m) => {
        // Monthly runs feed the shared liveState (see questMonthly.runBatch), so the
        // UI can render the same quest cards + progress as single-quest accounts.
        const quests = questService.getLive(m.accountId);
        const completedCount = Object.values(quests).filter((q) => q.state === "done").length;
        const busy = questMonthly.isRunning(m.accountId);
        // A failed last pass (dead token, Discord unreachable) stays on the badge
        // until a pass gets through — not just for the moment the live event shows.
        const failed = !busy && m.active ? m.lastError : null;
        return {
            accountId: m.accountId,
            username: m.username,
            mode: "monthly",
            status: busy ? "running" : failed ? failed.status : m.active ? "monthly" : "expired",
            error: failed?.error ?? null,
            errorAt: failed?.at ?? null,
            monthlyExpiresAt: m.monthlyExpiresAt,
            // Expired plans are erased a week later unless renewed — the UI counts down.
            purgeAt: m.purgeAt,
            selectedQuestIds: [],
            completedCount,
            running: busy,
            ref: m.ref ?? null,
            userAgent: m.userAgent ?? null,
            quests,
        };
    });
    return [...single, ...monthly];
}

/** GET /api/quests — per-quest + monthly accounts */
router.get("/", async (req, res, next) => {
    try {
        res.json(await combinedList());
    } catch (err) {
        next(err);
    }
});

// ── Control: schedule, pause, run now (declared before /:accountId routes, or
//    "control" would be read as an account id) ─────────────────────────────────

async function controlState() {
    return {
        settings: await questSettings.get(),
        status: await questMonthly.status(),
        // The quest task types the UI shows as on/off toggles (settings.disabledTaskTypes).
        taskTypes: questSettings.TASK_TYPES,
    };
}

/** GET /api/quests/control — settings + what the scheduler is doing */
router.get("/control", async (req, res, next) => {
    try {
        res.json(await controlState());
    } catch (err) {
        next(err);
    }
});

/** PATCH /api/quests/control/settings { run: {enabled,days,time}, enroll: {enabled,time}, parallelLimit, accountDelaySec, disabledTaskTypes } */
router.patch("/control/settings", async (req, res, next) => {
    try {
        await questSettings.update(req.body || {});
        // A time moved to earlier today is due now — don't wait for the minute tick.
        questMonthly.kick();
        res.json(await controlState());
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/**
 * POST /api/quests/control/pause — stop everything: single-quest loops (resumable),
 * the monthly pass and the enroll scan. New orders are stored and wait.
 */
router.post("/control/pause", async (req, res, next) => {
    try {
        await questSettings.setPaused(true);
        questService.pauseAll();
        questMonthly.stop();
        res.json(await controlState());
    } catch (err) {
        next(err);
    }
});

/** POST /api/quests/control/resume — relaunch paused loops; a schedule missed today catches up */
router.post("/control/resume", async (req, res, next) => {
    try {
        await questSettings.setPaused(false);
        await questService.restore();
        questMonthly.kick();
        res.json(await controlState());
    } catch (err) {
        next(err);
    }
});

/** POST /api/quests/control/run { accountId? } — monthly pass now (all subscribers, or one) */
router.post("/control/run", async (req, res, next) => {
    try {
        const accountId = req.body?.accountId ? String(req.body.accountId) : null;
        await questMonthly.runNow({ accountId });
        res.json(await controlState());
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/** POST /api/quests/control/enroll — daily enroll scan now */
router.post("/control/enroll", async (req, res, next) => {
    try {
        await questMonthly.enrollNow();
        res.json(await controlState());
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/** POST /api/quests/control/stop { what: "run" | "enroll" | "all" } — stop the pass / scan in flight */
router.post("/control/stop", async (req, res, next) => {
    try {
        const what = req.body?.what || "all";
        questMonthly.stop({ run: what !== "enroll", enroll: what !== "run" });
        res.json(await controlState());
    } catch (err) {
        next(err);
    }
});

/** POST /api/quests/preview { token, userAgent? } — resolve token + list its available quests */
router.post("/preview", async (req, res, next) => {
    try {
        const { token, userAgent } = req.body || {};
        if (!token) return res.status(400).json({ error: "Missing token." });
        res.json(await questService.previewToken(token, userAgent ?? null));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/**
 * POST /api/quests/start { token, userAgent?, mode, selectedQuestIds, ref, months }
 * Manual add (bypasses arnto-auto). `ref` = the owner's Discord user id so the
 * bot can tell whose token this is (and DM them). mode "monthly" activates a monthly
 * plan instead of an immediate run. Its quest events go to the project that
 * handles "quest.event" on the Discord bus (arnto-auto), which tells the owner.
 * Added by hand, it still counts in the shop's books at the regular price
 * (services/autoShopOrders.js).
 */
router.post("/start", async (req, res, next) => {
    try {
        const { token, userAgent, mode, selectedQuestIds, ref, months } = req.body || {};
        if (!token) return res.status(400).json({ error: "Missing token." });
        const ownerRef = ref ? String(ref).trim() : null;
        // No URL: the callback is addressed to a project, delivered on the bus.
        const webhookBotId = discordBus.handlerOf("quest.event");
        const webhookUrl = null;

        if (mode === "monthly") {
            return res.status(201).json(
                await questMonthly.activate({
                    token,
                    userAgent: userAgent ?? null,
                    months: months || 1,
                    ref: ownerRef,
                    webhookUrl,
                    webhookBotId,
                    manual: true,
                }),
            );
        }
        res.status(201).json(
            await questService.startAccount({
                token,
                userAgent: userAgent ?? null,
                mode,
                selectedQuestIds,
                ref: ownerRef,
                webhookUrl,
                webhookBotId,
                manual: true,
            }),
        );
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/** POST /api/quests/:accountId/stop — stop the run loop (keeps the record) */
router.post("/:accountId/stop", async (req, res, next) => {
    try {
        await questService.stopAccount(req.params.accountId);
        res.json({ ok: true });
    } catch (err) {
        next(err);
    }
});

/** POST /api/quests/:accountId/resume — run a stopped/failed/finished single-quest account again */
router.post("/:accountId/resume", async (req, res, next) => {
    try {
        res.json(await questService.resumeAccount(req.params.accountId));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/**
 * POST /api/quests/:accountId/check-token { plan: "single" | "monthly", notify }
 * Ask Discord whether the stored token still works. A dead one is recorded like a run
 * records it; `notify: true` also tells arnto-auto, which DMs the buyer to send a new
 * token. One account per call — the page walks the list, so no request runs long.
 * `plan` picks the record: one account id can have a single order and a monthly plan.
 */
router.post("/:accountId/check-token", async (req, res, next) => {
    try {
        const { plan, notify } = req.body || {};
        const svc = plan === "monthly" ? questMonthly : questService;
        res.json(await svc.checkToken(req.params.accountId, { notify: notify === true }));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/**
 * POST /api/quests/:accountId/token { token, userAgent? } — replace the stored token by
 * hand (the buyer sent a new one to staff, or the admin logged in again). An optional
 * userAgent is stored with it (blank → the built-in UA). The token must log
 * into this same account. It goes on every record of the account — its single order
 * AND its monthly plan: one Discord account, one working token, and the account page
 * only shows one of the two. A single order the dead token stopped runs again
 * (questService.replaceToken); a plan uses it from its next pass. Nobody is messaged.
 * Answers { accountId, username, updated: [{ plan, status, restarted, note }] }.
 */
router.post("/:accountId/token", async (req, res, next) => {
    try {
        const { accountId } = req.params;
        const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
        const userAgent = typeof req.body?.userAgent === "string" ? req.body.userAgent.trim() : null;
        if (!token) return res.status(400).json({ error: "Missing token." });
        const hasSingle = !!(await questService.getAccount(accountId));
        const hasMonthly = (await questMonthly.list()).some((m) => m.accountId === accountId);
        if (!hasSingle && !hasMonthly) return res.status(404).json({ error: "Account not found." });

        const resolved = await questService.resolveReplacement(accountId, token, userAgent);
        const updated = [
            await questService.replaceToken(accountId, token, resolved, userAgent),
            await questMonthly.replaceToken(accountId, token, resolved, userAgent),
        ].filter(Boolean);
        res.json({ accountId, username: resolved.username, updated });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/**
 * POST /api/quests/:accountId/extend { months } — OWNER ONLY. Add whole months to a
 * monthly plan using the token already stored: no token to re-paste, no Discord call.
 * Free — it books no shop order (questMonthly.extend). Only monthly plans have time to
 * extend; a single-quest account (or one past its renew week) answers 404.
 */
router.post("/:accountId/extend", ownerOnly, async (req, res, next) => {
    try {
        res.json(await questMonthly.extend(req.params.accountId, { months: req.body?.months }));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/** DELETE /api/quests/:accountId — stop + delete the account (per-quest AND/OR monthly) */
router.delete("/:accountId", async (req, res, next) => {
    try {
        await questService.removeAccount(req.params.accountId);
        await questMonthly.remove(req.params.accountId);
        res.json({ ok: true });
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/quests/stream — Server-Sent Events for realtime progress.
 * Auth via ?token= (EventSource can't set headers); handled by authMiddleware on
 * the mount. Streams every questService.bus event.
 */
router.get("/stream", async (req, res, next) => {
    try {
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders();

        // Initial snapshot so the UI can render current state immediately.
        res.write(
            `data: ${JSON.stringify({ type: "snapshot", accounts: englishErrors(await combinedList()) })}\n\n`,
        );

        const onEvent = (evt) => {
            try {
                res.write(`data: ${JSON.stringify(englishErrors(evt))}\n\n`);
            } catch {}
        };
        questService.bus.on("event", onEvent);
        const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);

        req.on("close", () => {
            clearInterval(keepAlive);
            questService.bus.off("event", onEvent);
        });
    } catch (err) {
        next(err);
    }
});

/** GET /api/quests/:accountId — one account + its live quests (defined AFTER
 *  /stream so that path isn't captured as :accountId). */
router.get("/:accountId", async (req, res, next) => {
    try {
        const acc = await questService.getAccount(req.params.accountId);
        if (!acc) return res.status(404).json({ error: "Account not found." });
        res.json(acc);
    } catch (err) {
        next(err);
    }
});

module.exports = router;

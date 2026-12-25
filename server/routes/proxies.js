const express = require("express");
const router = express.Router();
const proxyStore = require("../services/proxyStore");
const proxyPool = require("../services/proxyPool");
const proxySource = require("../services/proxySource");
const proxyRelay = require("../services/proxyRelay");

// Mounted behind authMiddleware (see index.js).
//
// The proxies YOU supply to the panel, plus the per-feature switches that decide
// whether a feature draws from them, from the agent VPSes, or both.
//
// NOTE the neighbouring /api/proxy (singular, routes/proxy.js) is a different
// thing: it pins a BOT's public IP to a VPS via proxychains. This one is the pool
// the panel itself egresses through — Auto Quest today, more features later.

// ── Meta + settings (declared before /:id so they are not read as an id) ─────────

/**
 * GET /api/proxies/features — tính năng nào đang dùng pool này.
 * Trang /proxies dựng tab và ô chọn `uses` từ đây, để thêm một feature mới chỉ
 * phải sửa proxyStore/proxyPool chứ không phải sửa cả UI.
 */
router.get("/features", (req, res) => {
    res.json({
        features: proxyStore.KNOWN_USES.map((key) => ({
            key,
            label: { quest: "Auto Quest", badge: "Auto Badge", download: "Video downloads" }[key] || key,
        })),
        defaultUses: proxyStore.DEFAULT_USES,
    });
});

// ── Settings ─────────────────────────────────────────────────────────────────────

/** GET /api/proxies/settings/:feature — switches + what the pool looks like now */
router.get("/settings/:feature", async (req, res, next) => {
    try {
        res.json(await proxyPool.describePool(req.params.feature));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/** PATCH /api/proxies/settings/:feature { useNodes, useCustomProxies, priority } */
router.patch("/settings/:feature", async (req, res, next) => {
    try {
        await proxyPool.updateSettings(req.params.feature, req.body || {});
        res.json(await proxyPool.describePool(req.params.feature));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

// ── Proxy API: giving these proxies to other projects (services/proxySource.js) ───

/** GET /api/proxies/source — is the API on, and its key */
router.get("/source", async (req, res, next) => {
    try {
        res.json(await proxySource.describe());
    } catch (err) {
        next(err);
    }
});

/** POST /api/proxies/source/key — turn it on, or replace the key */
router.post("/source/key", async (req, res, next) => {
    try {
        res.status(201).json(await proxySource.newKey());
    } catch (err) {
        next(err);
    }
});

/** DELETE /api/proxies/source/key — turn it off */
router.delete("/source/key", async (req, res, next) => {
    try {
        res.json(await proxySource.turnOff());
    } catch (err) {
        next(err);
    }
});

// ── CRUD ─────────────────────────────────────────────────────────────────────────

/** GET /api/proxies — every registered proxy (credentials masked) */
router.get("/", async (req, res, next) => {
    try {
        res.json({
            proxies: await proxyStore.list(),
            protocols: proxyStore.PROTOCOLS,
            uses: proxyStore.KNOWN_USES,
        });
    } catch (err) {
        next(err);
    }
});

/** POST /api/proxies — add one proxy */
router.post("/", async (req, res, next) => {
    try {
        const created = await proxyStore.create(req.body || {});
        await proxyRelay.sync();
        res.status(201).json(created);
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/**
 * POST /api/proxies/bulk { text, defaults }
 * Paste a list; per-line failures come back in `errors` instead of failing the lot.
 */
router.post("/bulk", async (req, res, next) => {
    try {
        const { text, defaults } = req.body || {};
        if (!text) return res.status(400).json({ error: "No proxy lines given." });
        res.status(201).json(await proxyStore.bulkCreate(text, defaults || {}));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/** PATCH /api/proxies/:id — omit `password` to keep the stored one */
router.patch("/:id", async (req, res, next) => {
    try {
        const updated = await proxyStore.update(req.params.id, req.body || {});
        await proxyRelay.sync();
        res.json(updated);
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/** DELETE /api/proxies/:id */
router.delete("/:id", async (req, res, next) => {
    try {
        await proxyStore.remove(req.params.id);
        await proxyRelay.sync();
        res.json({ ok: true });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/** POST /api/proxies/:id/test — what IP does this proxy egress from? */
router.post("/:id/test", async (req, res, next) => {
    try {
        res.json(await proxyStore.test(req.params.id));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/**
 * POST /api/proxies/:id/rotate — fetch the provider's rotate link now.
 * Refused while a run holds the proxy: changing the IP mid-run is the one thing
 * that can break an in-flight quest (see proxyPool's header).
 */
router.post("/:id/rotate", async (req, res, next) => {
    try {
        if (proxyPool.isBusy(req.params.id))
            return res
                .status(409)
                .json({ error: "The proxy is in use by a run — try again when it finishes." });
        res.json(await proxyStore.rotate(req.params.id, { force: true, reason: "manual" }));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

module.exports = router;

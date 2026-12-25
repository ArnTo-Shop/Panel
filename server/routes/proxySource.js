const express = require("express");
const router = express.Router();
const proxySource = require("../services/proxySource");

// Public mount, guarded by its own key (services/proxySource.js says why it is not
// under /api/external).

/**
 * GET /api/public/proxy?key=…[&id=<proxy id>][&format=txt]
 * The key may also come as the x-api-key header, which keeps it out of access logs.
 * JSON by default; format=txt answers just ip:port:user:pass.
 */
router.get("/", async (req, res) => {
    // Credentials: no cache on the way may keep them.
    res.set("Cache-Control", "no-store");
    const txt = req.query.format === "txt";
    const fail = (status, error) =>
        txt ? res.status(status).type("text/plain").send(error) : res.status(status).json({ ok: false, error });
    try {
        if (!(await proxySource.verify(req.headers["x-api-key"] || req.query.key))) return fail(401, "Invalid API key.");
        const id = typeof req.query.id === "string" ? req.query.id : "";
        const found = await proxySource.pick({ id });
        if (txt) return res.type("text/plain").send(found.proxy);
        res.json({ ok: true, ...found });
    } catch (err) {
        if (err.status) return fail(err.status, err.message);
        // Not next(err): the request URL holds the key and must not reach a log.
        console.error(`[ProxySource] ${err.message}`);
        fail(500, "Internal error.");
    }
});

module.exports = router;

const express = require("express");
const db = require("../db");
const menus = require("../services/ticketMenuService");

// Ticket menus (services/ticketMenuService.js), two routers:
//
//   /api/external/ticket-menus  ArnTo-Shop's tickets and /menu (apiKeyMiddleware) —
//                               a project key, and once the menus are imported only
//                               the owner's. The FULL set of routes (services,
//                               products, sellers, settings) — the bot still owns
//                               and edits every part over the API; UNCHANGED.
//   /api/ticket-menus           the Ticket Menus PAGE (pageAuth("ticketMenus")). A
//                               thin composition layer now: it no longer creates
//                               products or sellers — those are their own pages
//                               (/api/products, staff; /api/sellers, owner only —
//                               bank accounts are money, CLAUDE.md rule 30). The
//                               page only arranges existing products into services.
//
//   External (build({external:true})):
//     GET    /                     services, products, "Khác", sellers
//     POST   /import               the shop's old menus, once
//     POST   /services   PUT /services/:key   DELETE /services/:key   POST /services/:key/move
//     POST   /products   PUT /products/:id    DELETE /products/:id    POST /products/:id/move
//     POST   /sellers    PUT /sellers/:id     DELETE /sellers/:id
//     PUT    /settings             { other, sellers }
//
//   Panel (buildPanel()):
//     GET    /                     the same view + ownerName
//     POST   /services   PUT /services/:key   DELETE /services/:key   POST /services/:key/move
//     PUT    /services/:key/replies/:productId  { text, enabled }  automatic reply ("other" = "Khác")
//     POST   /products/:id/move    { position }         order (shared by every menu)
//     PUT    /products/:id/menus   { services, enabled } which menus a product is in / shown in
//     PUT    /settings             { other }            "Khác" only — sellers are owner only

const handle = (fn) => async (req, res) => {
    try {
        res.json(await fn(req));
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

/** The shop-facing API: the bot owns every part, so the full CRUD is here. */
const build = ({ external }) => {
    const router = express.Router();
    // A change from the page tells the shop to re-read; one the shop made, not.
    const opts = { notify: !external };

    if (external) {
        router.use((req, res, next) => {
            const botId = req.apiCaller?.botId;
            if (!botId) return res.status(403).json({ error: "Ticket menus need a project API key (Panel Settings → API Keys)" });
            if (!menus.canAccess(botId)) return res.status(403).json({ error: "The ticket menus belong to another project" });
            next();
        });
        router.post("/import", handle((req) => menus.importFrom(req.apiCaller.botId, req.body || {})));
        router.get("/", handle(() => menus.get()));
    } else {
        router.get(
            "/",
            handle(async () => {
                const data = menus.get();
                const bot = data.owner ? await db.findOne("bots", { _id: data.owner }).catch(() => null) : null;
                return { ...data, ownerName: bot?.name || null };
            }),
        );
    }

    router.post("/services", handle((req) => menus.createService(req.body || {}, opts)));
    router.put("/services/:key", handle((req) => menus.updateService(req.params.key, req.body || {}, opts)));
    router.delete("/services/:key", handle((req) => menus.deleteService(req.params.key, opts)));
    router.post("/services/:key/move", handle((req) => menus.moveService(req.params.key, req.body?.position, opts)));

    router.post("/products", handle((req) => menus.createProduct(req.body || {}, opts)));
    router.put("/products/:id", handle((req) => menus.updateProduct(req.params.id, req.body || {}, opts)));
    router.delete("/products/:id", handle((req) => menus.deleteProduct(req.params.id, opts)));
    router.post("/products/:id/move", handle((req) => menus.moveProduct(req.params.id, req.body?.position, opts)));

    router.post("/sellers", handle((req) => menus.createSeller(req.body || {}, opts)));
    router.put("/sellers/:id", handle((req) => menus.updateSeller(req.params.id, req.body || {}, opts)));
    router.delete("/sellers/:id", handle((req) => menus.deleteSeller(req.params.id, opts)));

    router.put("/settings", handle((req) => menus.updateSettings(req.body || {}, opts)));
    return router;
};

/**
 * The panel page: services + ping templates + "Khác", and composing existing
 * products into those services. Products are created/edited on the Products page
 * (/api/products); sellers (bank accounts) on the owner-only Sellers page
 * (/api/sellers). So there is NO product create/rename/delete and NO seller CRUD
 * here — only arranging products into menus.
 */
const buildPanel = () => {
    const router = express.Router();
    const opts = { notify: true }; // a page change always tells the shop to re-read

    router.get(
        "/",
        handle(async () => {
            const data = menus.get();
            const bot = data.owner ? await db.findOne("bots", { _id: data.owner }).catch(() => null) : null;
            return { ...data, ownerName: bot?.name || null };
        }),
    );

    router.post("/services", handle((req) => menus.createService(req.body || {}, opts)));
    router.put("/services/:key", handle((req) => menus.updateService(req.params.key, req.body || {}, opts)));
    router.delete("/services/:key", handle((req) => menus.deleteService(req.params.key, opts)));
    router.post("/services/:key/move", handle((req) => menus.moveService(req.params.key, req.body?.position, opts)));

    // What the shop's account answers when a customer picks this service + product.
    router.put(
        "/services/:key/replies/:productId",
        handle((req) => menus.setReply(req.params.key, req.params.productId, { text: req.body?.text, enabled: req.body?.enabled }, opts)),
    );

    // Composition only: a product's order, and which menus it is in / whether it shows.
    router.post("/products/:id/move", handle((req) => menus.moveProduct(req.params.id, req.body?.position, opts)));
    router.put(
        "/products/:id/menus",
        handle((req) => {
            const patch = {};
            if (req.body?.services !== undefined) patch.services = req.body.services;
            if (req.body?.enabled !== undefined) patch.enabled = req.body.enabled;
            return menus.updateProduct(req.params.id, patch, opts);
        }),
    );

    // "Khác" only; sellers are managed on the owner-only Sellers page.
    router.put("/settings", handle((req) => menus.updateSettings({ other: req.body?.other }, opts)));
    return router;
};

module.exports = { panel: buildPanel(), external: build({ external: true }) };

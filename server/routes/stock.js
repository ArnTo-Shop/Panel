const express = require("express");
const stock = require("../services/stockService");
const { hasGrant } = require("../middleware/auth");

// Mounted at /api/stock behind pageAuth("stock") — the Stock page (services/stockService.js).
//
// What an item IS (its content — an account, a code) shows only to a role
// holding "See the goods" (stock.items): supporters see how much is in stock and
// who delivered what, never the goods themselves (user, 2026-12-20). Every
// answer below that carries content leaves it out for anyone else.
//
//   GET    /status                              who delivers / reminds right now
//   GET    /products                            product types with stock counts
//   POST   /products                            create
//   PUT    /products/:id                        edit
//   DELETE /products/:id                        delete with its stock and history
//   GET    /products/:id/items                  what is in stock
//   POST   /products/:id/items                  { text, allowDuplicates } paste items
//   DELETE /products/:id/items                  empty the stock
//   DELETE /products/:id/items/:itemId          one item
//   POST   /deliver                             { productId, buyerId, days? } → the assistant DMs one
//   GET    /deliveries?productId=               history
//   POST   /deliveries/:id/extend               { days }
//   POST   /deliveries/:id/reminders            { enabled }

const router = express.Router();

const handle = (fn) => async (req, res, next) => {
    try {
        res.json(await fn(req));
    } catch (err) {
        next(err);
    }
};

const seesGoods = (req) => hasGrant(req.auth, "stock.items");
const without = (x, key) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== key));
const noContent = (req, x) => (!x || seesGoods(req) ? x : without(x, "content"));

router.get("/status", handle(() => stock.status()));

router.get("/products", handle(() => ({ products: stock.listProducts(), defaultMessage: stock.DEFAULT_MESSAGE })));
router.post("/products", handle((req) => stock.createProduct(req.body || {})));
router.put("/products/:id", handle((req) => stock.updateProduct(req.params.id, req.body || {})));
router.delete("/products/:id", handle((req) => stock.deleteProduct(req.params.id)));

router.get("/products/:id/items", handle((req) => ({ items: stock.listItems(req.params.id).map((i) => noContent(req, i)) })));
router.post("/products/:id/items", handle((req) => stock.addItems(req.params.id, req.body || {})));
router.delete("/products/:id/items", handle((req) => stock.clearItems(req.params.id)));
router.delete("/products/:id/items/:itemId", handle((req) => stock.deleteItem(req.params.id, req.params.itemId)));

router.post(
    "/deliver",
    handle(async (req) => {
        const out = await stock.deliver({ product: req.body?.productId, buyerId: req.body?.buyerId, days: req.body?.days, staffTag: "Panel", via: "panel" });
        return !out || seesGoods(req) ? out : without(out, "item");
    }),
);

router.get("/deliveries", handle((req) => ({ deliveries: stock.listDeliveries({ productId: req.query.productId || null }).map((d) => noContent(req, d)) })));
router.post("/deliveries/:id/extend", handle(async (req) => noContent(req, await stock.extendDelivery(req.params.id, req.body?.days))));
router.post("/deliveries/:id/reminders", handle(async (req) => noContent(req, await stock.setDeliveryReminders(req.params.id, !!req.body?.enabled))));

module.exports = router;

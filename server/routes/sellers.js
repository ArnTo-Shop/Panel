const express = require("express");
const menus = require("../services/ticketMenuService");
const { grantAuth } = require("../middleware/auth");

// Sellers (services/ticketMenuService.js) — their own page, in the role table
// (key "sellers", mounted with pageAuth("sellers") in server/index.js). A
// seller has a bank account (for the per-seller payment QR): until roles
// (2026-12-20) this was the owner's alone; now the owner decides per role —
// staff see it by default, admins change it, and removing a seller takes the
// "Delete sellers" grant on top of Edit, which no role holds by default.
//
//   GET    /          { sellers, products }  — products lets the page show / warn
//                     how many reference a seller before it is removed
//   POST   /          { id, name, bank: { bankCode, account, holder }, category, active }
//   PUT    /:id
//   DELETE /:id       the seller goes; products that named it keep the raw id
//                     (grant sellers.delete)

const handle = (fn) => async (req, res) => {
    try {
        res.json(await fn(req));
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

const router = express.Router();
const opts = { notify: true }; // a change here may move a ticket's category / QR → tell the shop

router.get(
    "/",
    handle(() => {
        const data = menus.get();
        return { sellers: data.sellers, products: data.products };
    }),
);
router.post("/", handle((req) => menus.createSeller(req.body || {}, opts)));
router.put("/:id", handle((req) => menus.updateSeller(req.params.id, req.body || {}, opts)));
router.delete("/:id", grantAuth("sellers.delete", "delete sellers"), handle((req) => menus.deleteSeller(req.params.id, opts)));

module.exports = router;

const express = require("express");
const supporters = require("../services/supporterService");
const ticketMenus = require("../services/ticketMenuService");

// Supporters (services/supporterService.js), two routers:
//
//   /api/supporters                    the Supporters page (authMiddleware)
//     GET    /status                   who answers on Discord, totals, the sellers, mySellerId
//     GET    /banks                    VietQR's bank list (cached a day)
//     GET    /settings                 the welcome / farewell DM texts
//     PUT    /settings                 { welcome, farewell } ("" = the default)
//     GET    /?all=1                   supporters (all = with the ones who left); missing names
//                                      are looked up on Discord first (a few seconds at most)
//     GET    /ledger?userId=&kind=     the salary history, newest first (same wait)
//     POST   /sync                     the shop checks the Supporter role
//     POST   /                         { userId, bankCode, bankBin, accountNumber, accountName, note }
//     GET    /:userId
//     PUT    /:userId                  bank details / note
//     DELETE /:userId                  they leave (balance must be 0)
//     POST   /:userId/credit           { kind: add | deduct, amount, sellerId, note }
//     POST   /:userId/payout           { note } — the whole balance was transferred
//
//   /api/external/supporters           ArnTo-Shop (apiKeyMiddleware) — a project key,
//                                      and once imported only the owner's. Each change
//                                      answers with `event`, which the shop applies on
//                                      Discord itself (role, DM, salary log).
//     POST   /import                   { supporters, welcome, farewell } its old list, once
//     GET    /                         { imported, supporters }
//     GET    /:userId
//     POST   /                         { userId, userTag, bankCode, bankBin, accountNumber, byId, byTag }
//     DELETE /:userId                  { byId, byTag }
//     POST   /:userId/credit           { kind: salary | add | deduct, amount, sellerId, orderId, note, byId, byTag }
//     POST   /:userId/payout           { note, byId, byTag }

const handle = (fn) => async (req, res) => {
    try {
        res.json(await fn(req));
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
};

// ── VietQR banks ─────────────────────────────────────────────────────────────

// Shared with Tools → VietQR (services/vietqrBanks.js).
const { bankList } = require("../services/vietqrBanks");

// ── The page ─────────────────────────────────────────────────────────────────

const panel = express.Router();

// Who on the panel made the change — a staff member by their Discord tag (and
// id), or the owner. It becomes the ledger entry's by_id / by_tag, i.e. the
// "By" column: before this everyone showed the flat "Panel", so you could not
// tell which staff member or the owner paid a supporter. (Same shape as
// botMessages.actorOf; Discord-side actions keep carrying the shop's byId/byTag.)
const fromPanel = (req) => {
    const a = req.auth;
    if (a?.kind === "staff") return { via: "panel", byId: a.staff.userId, byTag: a.staff.userTag || a.staff.userId };
    return { via: "panel", byTag: "Owner" };
};

// `mySellerId`: the seller the signed-in staff member is, or acts for as a
// delegate (Sellers page) — the page preselects it as "Owed by", so a delegate's
// bonus counts as their seller's like it does with /supporter-add. The owner
// login carries no Discord ID, so for the owner it is null (pick by hand).
panel.get(
    "/status",
    handle((req) => {
        let sellers = [];
        let mySellerId = null;
        try {
            sellers = ticketMenus.get().sellers.map((s) => ({ id: s.id, name: s.name }));
            if (req.auth?.kind === "staff") mySellerId = ticketMenus.sellerFor(req.auth.staff?.userId);
        } catch {
            /* no ticket menus yet */
        }
        return { ...supporters.status(), sellers, mySellerId };
    }),
);
panel.get("/banks", handle(async () => ({ banks: await bankList() })));
panel.get("/settings", handle(() => supporters.getSettings()));
panel.put("/settings", handle((req) => supporters.setSettings(req.body || {})));
// Both wait a little for the names still missing (the panel's bot looks them up).
panel.get(
    "/",
    handle(async (req) => {
        await supporters.namesReady();
        return { supporters: supporters.list({ all: !!req.query.all }) };
    }),
);
panel.get(
    "/ledger",
    handle(async (req) => {
        await supporters.namesReady();
        return { entries: supporters.ledger({ userId: req.query.userId || null, kind: req.query.kind || null }) };
    }),
);
panel.post("/sync", handle(() => supporters.syncRoles()));
panel.post("/", handle((req) => supporters.add(req.body || {}, fromPanel(req))));
panel.get("/:userId", handle((req) => supporters.get(req.params.userId)));
panel.put("/:userId", handle((req) => supporters.update(req.params.userId, req.body || {})));
panel.delete("/:userId", handle((req) => supporters.remove(req.params.userId, fromPanel(req))));
panel.post(
    "/:userId/credit",
    handle((req) => {
        const body = req.body || {};
        // Salary comes from /done with its order; the page adds or deducts.
        if (!["add", "deduct"].includes(body.kind)) throw Object.assign(new Error("kind must be add or deduct"), { status: 400 });
        return supporters.credit(req.params.userId, body, fromPanel(req));
    }),
);
panel.post("/:userId/payout", handle((req) => supporters.payout(req.params.userId, req.body || {}, fromPanel(req))));

// ── ArnTo-Shop ───────────────────────────────────────────────────────────────

const external = express.Router();

external.use((req, res, next) => {
    const botId = req.apiCaller?.botId;
    if (!botId) return res.status(403).json({ error: "Supporters need a project API key (Panel Settings → API Keys)" });
    if (!supporters.canAccess(botId)) return res.status(403).json({ error: "The supporters belong to another project" });
    next();
});

const fromDiscord = (req) => ({ via: "discord", byId: req.body?.byId, byTag: req.body?.byTag });

external.post("/import", handle((req) => supporters.importFrom(req.apiCaller.botId, req.body || {})));
external.get("/", handle(() => ({ imported: supporters.status().imported, supporters: supporters.list() })));
external.get("/:userId", handle((req) => supporters.get(req.params.userId)));
external.post("/", handle((req) => supporters.add(req.body || {}, fromDiscord(req))));
external.delete("/:userId", handle((req) => supporters.remove(req.params.userId, fromDiscord(req))));
external.post("/:userId/credit", handle((req) => supporters.credit(req.params.userId, req.body || {}, fromDiscord(req))));
external.post("/:userId/payout", handle((req) => supporters.payout(req.params.userId, req.body || {}, fromDiscord(req))));

module.exports = { panel, external, _fromPanel: fromPanel };

const express = require("express");
const handbook = require("../services/handbookService");
const botMessages = require("../services/botMessages");
const { grantAuth } = require("../middleware/auth");

// Mounted at /api/handbook behind pageAuth("handbook") — the Handbook page
// (services/handbookService.js). The owner picks the channel; staff with the
// page write and publish. ArnTo-assistant does the posting, over the bus
// (reuses the Messages path).
//
//   GET    /                 the handbook: channel, sections, per-section status
//   GET    /status           which bot posts, is the bus up (from botMessages)
//   GET    /targets          servers and channels the caller may post in (the map)
//   POST   /targets/reload   load the channel map from the bot now (every 10 min)
//   PUT    /channel          { channelId, channelName } — OWNER ONLY
//   POST   /sections         { title, body }
//   PUT    /sections/:id     { title, body }
//   DELETE /sections/:id
//   POST   /sections/order   { ids: [...] } — reorder
//   POST   /publish          send new sections, edit changed ones, in place
//   POST   /republish        delete all and repost in order (fixes order)
//   POST   /unpublish        delete all messages, forget the ids

const router = express.Router();

const handle = (fn) => async (req, res, next) => {
    try {
        res.json(await fn(req));
    } catch (err) {
        next(err);
    }
};

/** Setting the target channel takes the "Handbook channel" grant on top of Edit (Panel Settings → Access). */
const channelGrant = grantAuth("handbook.channel", "change the handbook channel");

router.get("/", handle(() => handbook.get()));
router.get("/status", handle((req) => botMessages.status(req.auth)));
router.get("/targets", handle((req) => botMessages.targets({ auth: req.auth })));
router.post("/targets/reload", handle((req) => botMessages.reload(req.auth)));

router.put("/channel", channelGrant, handle((req) => handbook.setChannel(req.body || {}, req.auth)));

router.post("/sections", handle((req) => handbook.addSection(req.body || {}, req.auth)));
router.put("/sections/:id", handle((req) => handbook.updateSection(req.params.id, req.body || {}, req.auth)));
router.delete("/sections/:id", handle((req) => handbook.removeSection(req.params.id, req.auth)));
router.post("/sections/order", handle((req) => handbook.reorder(req.body?.ids, req.auth)));

router.post("/publish", handle((req) => handbook.publish(req.auth)));
router.post("/republish", handle((req) => handbook.republishAll(req.auth)));
router.post("/unpublish", handle((req) => handbook.unpublishAll(req.auth)));

module.exports = router;

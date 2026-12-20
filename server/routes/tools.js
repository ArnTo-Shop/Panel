const express = require("express");
const botTools = require("../services/botTools");
const video = require("../services/videoDownloader");
const fx = require("../services/fxRates");
const vietqrBanks = require("../services/vietqrBanks");
const idLookup = require("../services/idLookup");
const webhookLookup = require("../services/webhookLookup");
const serverLookup = require("../services/serverLookup");

// The Tools page's small features (client/src/pages/tools), two routers:
//
//   /api/tools                     everyone signed in, staff with no page too
//                                  (signedInAuth — user, 2026-12-20). What the owner
//                                  alone may see stays the owner's: the lookups'
//                                  "On this panel" part (projects, the panel's .env,
//                                  its settings) is left out for staff, and each staff
//                                  member sees only their own downloads.
//     POST   /bot-token/check        { token } → is it alive, whose bot, its servers
//                                    (body, never the URL: tokens stay out of every log)
//     GET    /bot-invite/app/:id     the application behind a client ID, for an invite link
//     GET    /video/status           yt-dlp / ffmpeg on this machine, downloads running
//     POST   /video/update           look for a newer yt-dlp now
//     POST   /video/probe            { url, useProxy } → title, formats, subtitles…
//     GET    /video/jobs             the downloads, newest first
//     POST   /video/jobs             { url, title, site, useProxy, kind, … } → a new download
//     POST   /video/direct           { parts: [{ url, kind }], title, label } → a download of
//                                    fbcdn.net links read out of a page source in the browser
//     GET    /video/jobs/:id
//     DELETE /video/jobs/:id         cancel it, or forget it and delete its file
//     GET    /fx/rates               market rates (vs USD) + Vietcombank's VND buy/sell, cached
//     GET    /vietqr/banks           VietQR's bank list (code, BIN, name, logo), cached a day
//     GET    /discord-id/:id         when it was made, who / what it is on Discord, and on this panel (owner)
//     POST   /webhook/lookup         { url } → does a webhook URL work, where it posts, who made
//                                    it, where this panel uses it (owner) (body: the URL is a secret)
//     POST   /server/lookup          { q: ID | invite | channel link } → what Discord shows of a
//                                    server, where this panel uses it (owner) (body: an invite to a
//                                    private server stays out of logs)
//
//   /api/tools/video/file          no login: a plain link cannot send Authorization
//     GET    /:id?t=<ticket>         the finished file; the ticket comes only from the
//                                    job routes above, to whoever may see that job, and
//                                    opens that one file

const panel = express.Router();

/** The lookups' "On this panel" part reads the owner's pages (Bots, Panel Settings…). */
const ownerSees = (req) => ({ panel: req.auth?.kind === "owner" });

const handle = (fn) => async (req, res, next) => {
    try {
        res.json(await fn(req));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
};

panel.post(
    "/bot-token/check",
    handle((req) => botTools.checkToken(req.body?.token)),
);
panel.get(
    "/bot-invite/app/:id",
    handle((req) => botTools.lookupApp(req.params.id)),
);

panel.get("/video/status", handle(() => video.tools()));
panel.post("/video/update", handle(() => video.updateNow()));
panel.post(
    "/video/probe",
    handle((req) => video.probe(req.body?.url, { useProxy: !!req.body?.useProxy })),
);
panel.get("/video/jobs", handle((req) => video.list(req.auth)));
panel.post(
    "/video/jobs",
    handle((req) => video.create(req.body || {}, req.auth)),
);
panel.post(
    "/video/direct",
    handle((req) => video.createDirect(req.body || {}, req.auth)),
);
panel.get(
    "/video/jobs/:id",
    handle((req) => video.get(req.params.id, req.auth)),
);
panel.delete(
    "/video/jobs/:id",
    handle((req) => video.remove(req.params.id, req.auth)),
);

panel.get("/fx/rates", handle(() => fx.rates()));
panel.get("/vietqr/banks", handle(async () => ({ banks: await vietqrBanks.bankList() })));
panel.get("/discord-id/:id", handle((req) => idLookup.lookup(req.params.id, ownerSees(req))));
panel.post("/webhook/lookup", handle((req) => webhookLookup.lookup(req.body?.url, ownerSees(req))));
panel.post("/server/lookup", handle((req) => serverLookup.lookup(req.body?.q, ownerSees(req))));

const videoFile = express.Router();
videoFile.get("/:id", (req, res, next) => {
    const file = video.fileFor(req.params.id, req.query.t);
    if (!file) return res.status(404).json({ error: "This download is gone (files are deleted after an hour)" });
    res.set("Cache-Control", "no-store");
    res.download(file.path, file.name, (err) => {
        if (err && !res.headersSent) next(err);
    });
});

module.exports = { panel, videoFile };

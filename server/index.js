// A backup waiting in restore/ (dropped there by hand, or staged by Panel
// Settings → Backup & Rollback) replaces the data and .env BEFORE anything
// reads them — so this must stay ahead of dotenv. See services/backupArchive.js.
require("./services/backupArchive").restore();
require("dotenv").config();
// Every console.error / console.warn also goes to DISCORD_PANEL_LOG_WEBHOOK (services/panelLog.js).
require("./services/panelLog").captureConsole();
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const path = require("path");

const authRoutes = require("./routes/auth");
const botRoutes = require("./routes/bots");
const logRoutes = require("./routes/logs");
const systemRoutes = require("./routes/system");
const groupRoutes = require("./routes/groups");
const bulkRoutes = require("./routes/bulk");
const externalRoutes = require("./routes/external");
const panelRoutes = require("./routes/panel");
const githubRoutes = require("./routes/github");
const proxyRoutes = require("./routes/proxy");
const proxiesRoutes = require("./routes/proxies");
const tagRoutes = require("./routes/tags");
const notificationRoutes = require("./routes/notifications");
const nodeRoutes = require("./routes/nodes");
const shopOrderRoutes = require("./routes/shopOrders");
const decorRoutes = require("./routes/decors");
const questRoutes = require("./routes/quests");
const questExternalRoutes = require("./routes/questsExternal");
const pricingRoutes = require("./routes/pricing");
const pricingExternalRoutes = require("./routes/pricingExternal");
const badgeRoutes = require("./routes/badges");
const badgeExternalRoutes = require("./routes/badgesExternal");
const lavalinkRoutes = require("./routes/lavalink");
const { authMiddleware, pageAuth, signedInAuth } = require("./middleware/auth");
const { apiKeyMiddleware } = require("./middleware/apiKey");
const nodeContext = require("./middleware/nodeContext");
const errorHandler = require("./middleware/errorHandler");
const lifecycleGate = require("./middleware/lifecycleGate");
const lifecycle = require("./services/lifecycle");
const panelLease = require("./services/panelLease");
const panelMigration = require("./services/panelMigration");
const expiryService = require("./services/expiryService");
const backupService = require("./services/backupService");
const memoryMonitorService = require("./services/memoryMonitorService");
const restartGuardService = require("./services/restartGuardService");
const nodeService = require("./services/nodeService");
const termService = require("./services/termService");
const samplerService = require("./services/samplerService");
const proxyStore = require("./services/proxyStore");
const questService = require("./services/questService");
const questMonthly = require("./services/questMonthly");
const badgeService = require("./services/badgeService");
const lavalinkUpdater = require("./services/lavalinkUpdater");

// ─────────────────────────────────────────────────────────────────────────────
//  Validate critical env vars on startup
// ─────────────────────────────────────────────────────────────────────────────
// ADMIN_USERNAME + ADMIN_PASSWORD_HASH are the OWNER's account — full access,
// on approved devices only (services/ownerAccess.js; ADMIN_ALLOWED_IPS optional).
// Staff sign in with Discord (services/staffService.js) and reach only the
// pages the owner gave them: a mount with pageAuth("<page>") below. Every
// other mount uses authMiddleware, which is owner-only.
//
// NOTE: bots with no nodeId (or the legacy "local") are resolved at read time by
// nodeService.resolveNodeId → PANEL_NODE_ID, never rewritten in the DB.
// (BOTS_ROOT_DIR / SITES_ROOT_DIR belong to each node's agent, not to the panel.)
const required = [
    "ADMIN_USERNAME",
    "ADMIN_PASSWORD_HASH",
    "JWT_SECRET",
];
for (const key of required) {
    if (!process.env[key]) {
        console.error(`[Server] Missing required env var: ${key}`);
        process.exit(1);
    }
}

// ─────────────────────────────────────────────────────────────────────────────
//  App Setup
// ─────────────────────────────────────────────────────────────────────────────
const app = express();

// Security headers — disable CSP so React app can load from same origin
app.use(helmet({ contentSecurityPolicy: false }));

// CORS — in dev, allow Vite dev server; in prod, same origin only
app.use(
    cors({
        origin:
            process.env.NODE_ENV === "production"
                ? false
                : process.env.CLIENT_URL || "http://localhost:5173",
        credentials: true,
    }),
);

// env files could be a bit large. Shared data brings its own, larger parser.
const jsonBody = express.json({ limit: "2mb" });
app.use((req, res, next) => (req.path.startsWith("/api/external/data") ? next() : jsonBody(req, res, next)));

// ─────────────────────────────────────────────────────────────────────────────
//  API Routes
// ─────────────────────────────────────────────────────────────────────────────
// Public liveness probe. A panel move polls it through the target's agent and
// waits for state "active" at the new epoch; nothing sensitive in it.
// `url` is where people open this panel — the launcher on Vercel asks every
// panel domain and sends the browser to the active one with the highest epoch.
app.get("/api/health", async (req, res) => {
    const { state, info } = lifecycle.get();
    // A replaced panel says where the panel went (its public address, not a secret).
    const movedTo = state === "fenced" ? info?.url || null : undefined;
    const url = state === "fenced" ? undefined : await require("./services/panelDomains").currentUrl().catch(() => null);
    // Readable from any origin: a tab left on an old panel address reaches this
    // through a cross-origin redirect and learns where the panel is now.
    res.set("Access-Control-Allow-Origin", "*");
    res.json({ ok: state === "active", state, epoch: panelLease.current(), url, movedTo });
});
// Starting / moving / replaced: refuse writes (see middleware/lifecycleGate.js).
app.use("/api", lifecycleGate);
app.use("/api/auth", authRoutes);
app.use("/api/bots", authMiddleware, nodeContext, botRoutes);
app.use("/api/customer-projects", authMiddleware, require("./routes/customerProjects"));
app.use("/api/groups", authMiddleware, groupRoutes);
app.use("/api/bulk", authMiddleware, bulkRoutes);
app.use("/api/logs", logRoutes); // Auth handled per-route (SSE needs query-param token)
app.use("/api/system", authMiddleware, nodeContext, systemRoutes);
app.use("/api/panel", authMiddleware, panelRoutes);
app.use("/api/github", authMiddleware, githubRoutes);
app.use("/api/proxy", authMiddleware, proxyRoutes);
// /api/proxy pins a bot's IP to a VPS; /api/proxies is the panel's own egress pool.
app.use("/api/proxies", authMiddleware, proxiesRoutes);
app.use("/api/external/data", apiKeyMiddleware, require("./routes/dataExternal"));
app.use("/api/external/quests", apiKeyMiddleware, questExternalRoutes);
app.use("/api/external/pricing", apiKeyMiddleware, pricingExternalRoutes);
app.use("/api/external/badges", apiKeyMiddleware, badgeExternalRoutes);
// ArnTo-Auto's Deco Gift panel: catalog, and shop orders over the bus (services/decorGiftService.js).
app.use("/api/external/decor-gift", apiKeyMiddleware, require("./routes/decorGiftExternal"));
// ArnTo-assistant's /giao: the stock's product list, and delivering one item (services/stockService.js).
app.use("/api/external/stock", apiKeyMiddleware, require("./routes/stockExternal"));
// ArnTo-assistant's /voucher and its Claim / Reject buttons (services/voucherService.js).
app.use("/api/external/vouchers", apiKeyMiddleware, require("./routes/vouchersExternal"));
// ArnTo-Shop's ticket menus and /menu (services/ticketMenuService.js).
app.use("/api/external/ticket-menus", apiKeyMiddleware, require("./routes/ticketMenus").external);
// ArnTo-assistant's /form: the forms it posts in tickets (services/formService.js).
app.use("/api/external/forms", apiKeyMiddleware, require("./routes/forms").external);
// ArnTo-assistant's /giaotay: the delivery types it hands goods over with (services/deliveryService.js).
app.use("/api/external/deliveries", apiKeyMiddleware, require("./routes/deliveries").external);
// ArnTo-Shop's supporters: /supporter-*, salary from /done (services/supporterService.js).
app.use("/api/external/supporters", apiKeyMiddleware, require("./routes/supporters").external);
// ArnTo-Shop's CTVs (resellers): /ctv-new, /ctv-remove (services/resellerService.js).
app.use("/api/external/resellers", apiKeyMiddleware, require("./routes/resellers").external);
// ArnTo-assistant fetches the files uploaded on the Messages page (services/botMessages.js).
app.use("/api/external/messages", apiKeyMiddleware, require("./routes/messages").external);
// ArnTo-Shop lists its transcript channel for the Transcripts page (services/transcriptService.js).
app.use("/api/external/transcripts", apiKeyMiddleware, require("./routes/transcripts").external);
// ArnTo-assistant's /check server asks which servers someone owns (services/serverCheckService.js).
app.use("/api/external/server-check", apiKeyMiddleware, require("./routes/serverCheck").external);
app.use("/api/external", apiKeyMiddleware, externalRoutes);
app.use("/api/tags", authMiddleware, tagRoutes);
app.use("/api/notifications", authMiddleware, notificationRoutes);
app.use("/api/nodes", authMiddleware, nodeRoutes);
// Public: a new VPS joining with the one-command setup (token-guarded, see routes/join.js).
app.use("/api/join", require("./routes/join"));
// Public: a removed node's uninstall reporting back (token-guarded, see routes/nodeRemoval.js).
app.use("/api/node-removal", require("./routes/nodeRemoval"));
app.use("/api/shop", pageAuth("orders"), shopOrderRoutes);
app.use("/api/buyers", pageAuth("buyers"), require("./routes/buyers"));
// The ticket transcripts; /view is the frame's, keyed by a view ticket instead of the login (routes/transcripts.js).
app.use("/api/transcripts/view", require("./routes/transcripts").viewer);
app.use("/api/transcripts", pageAuth("transcripts"), require("./routes/transcripts").panel);
app.use("/api/decors", pageAuth("decors"), decorRoutes);
// Public, read-only: the decor site's live data (routes/decorsPublic.js).
app.use("/api/public/decors", require("./routes/decorsPublic"));
// Public: arnto-link hands over Discord's one-time code for Server Check (state signed, code needs our secret).
app.use("/api/public/server-check", require("./routes/serverCheck").public);
// Public: hands out one of the owner's proxies to whoever holds its key (services/proxySource.js).
app.use("/api/public/proxy", require("./routes/proxySource"));
app.use("/api/quests", pageAuth("quests"), questRoutes);
app.use("/api/pricing", pageAuth("pricing"), pricingRoutes);
app.use("/api/payment-accounts", authMiddleware, require("./routes/paymentAccounts"));
app.use("/api/badges", pageAuth("badges"), badgeRoutes);
app.use("/api/lavalink", authMiddleware, lavalinkRoutes);
app.use("/api/stock", pageAuth("stock"), require("./routes/stock"));
app.use("/api/vouchers", pageAuth("vouchers"), require("./routes/vouchers"));
app.use("/api/ticket-menus", pageAuth("ticketMenus"), require("./routes/ticketMenus").panel);
// Products referenced by the ticket menus — their own staff page.
app.use("/api/products", pageAuth("products"), require("./routes/products"));
// Sellers (with bank accounts for the payment QR) — a page of the role table:
// staff see it, deleting one is its own grant (routes/sellers.js).
app.use("/api/sellers", pageAuth("sellers"), require("./routes/sellers"));
app.use("/api/forms", pageAuth("forms"), require("./routes/forms").panel);
app.use("/api/deliveries", pageAuth("deliveries"), require("./routes/deliveries").panel);
app.use("/api/supporters", pageAuth("supporters"), require("./routes/supporters").panel);
app.use("/api/resellers", pageAuth("resellers"), require("./routes/resellers").panel);
// Compose a message and have ArnTo-assistant post it (services/botMessages.js).
app.use("/api/messages", pageAuth("messages"), require("./routes/messages").panel);
// Discohook-style messages through the shop server's webhooks (services/webhookMessages.js).
app.use("/api/webhooks", pageAuth("webhooks"), require("./routes/webhooks"));
// The supporter handbook: authored here, mirrored into a Discord channel by
// ArnTo-assistant (reuses the Messages path; services/handbookService.js).
app.use("/api/handbook", pageAuth("handbook"), require("./routes/handbook"));
// Which servers a linked person owns; the command is on ArnTo-assistant (services/serverCheckService.js).
app.use("/api/server-check", pageAuth("serverCheck"), require("./routes/serverCheck").panel);
// Who else may use the panel, and which pages (owner only).
app.use("/api/staff", authMiddleware, require("./routes/staff"));
// The devices the owner account works on (services/ownerAccess.js).
app.use("/api/owner-access", authMiddleware, require("./routes/ownerAccess"));
// CLI access keys (services/cliAccess.js): asking is public — Allow / Deny is on
// Discord — the list on Panel Settings → Security is owner only.
app.use("/api/cli-access/login", require("./routes/cliAccess").login);
app.use("/api/cli-access", authMiddleware, require("./routes/cliAccess").panel);
// Tools page: small features (bot token check, invite links, video downloads…), open to
// everyone signed in, staff with no page included (user, 2026-12-20; the owner's own data
// in them stays the owner's — routes/tools.js) — and a finished download, fetched with
// its ticket (a plain link has no login).
app.use("/api/tools/video/file", require("./routes/tools").videoFile);
app.use("/api/tools", signedInAuth("tools"), require("./routes/tools").panel);
// User information: the signed-in person's own page, everyone's landing page (routes/me.js).
app.use("/api/me", signedInAuth("me"), require("./routes/me"));

// ─────────────────────────────────────────────────────────────────────────────
//  Serve React Build in Production
// ─────────────────────────────────────────────────────────────────────────────
if (process.env.NODE_ENV === "production") {
    const distPath = path.join(__dirname, "../client/dist");
    app.use(express.static(distPath));
    // SPA fallback — all non-API routes serve index.html
    app.get("*", (req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
    });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Global Error Handler — must be last
// ─────────────────────────────────────────────────────────────────────────────
app.use(errorHandler);

// ─────────────────────────────────────────────────────────────────────────────
//  Scheduled Services
// ─────────────────────────────────────────────────────────────────────────────
// Every scheduled callback is wrapped in lifecycle.guard(), so these keep their
// timers but do nothing while the panel is not active (moving, or replaced).
const startBackgroundServices = () => {
    expiryService.start();
    backupService.start();
    memoryMonitorService.start();
    // Stops a project PM2 keeps restarting on its own (a crash loop).
    restartGuardService.start();
    nodeService.startHealthPolling();
    samplerService.start();
    // Rotates registered rotating proxies while they are idle; never mid-run.
    proxyStore.startRotationScheduler();
    // Proxies handed to other projects through this machine (their provider only accepts its IP).
    require("./services/proxyRelay").start();
    // Daily Lavalink release check (02:00 in the timezone stored in the settings).
    lavalinkUpdater.start().catch((e) => console.error("[Lavalink] Scheduler start failed:", e.message));
    // Resume any quest accounts that were running before a restart (or a move).
    questService.restore().catch((e) => console.warn("[Quest] restore error:", e.message));
    // Erase single-quest accounts older than the retention window (1 week), hourly.
    questService.startRetentionSweep();
    // Monthly subscription schedulers (Tue/Sat run + daily enroll scan).
    questMonthly.start();
    // Auto Badge: resume interrupted orders + the ~26h verification sweep.
    badgeService.start();
    // Re-claim every agent: one that was down at boot, or restarted since, learns
    // where its panel gateway should forward — and a newer panel fences this one.
    setInterval(lifecycle.guard(() => panelLease.claimAll().catch(() => {})), 5 * 60 * 1000);
    // Commands to the bots go through Discord, never over the network.
    require("./services/discordBus").start().catch((e) => console.error("[Bus] start failed:", e.message));
    // Auto Quest / Auto Badge orders kept in the shop's books (+ the one-time backfill).
    require("./services/autoShopOrders").start();
    // The public decor site's data snapshot follows the shared decor data.
    require("./services/decorSitePublisher").start();
    // Decors: bundle gift prices go by composition — the old sum-keyed ones are moved once.
    require("./services/decorService").start();
    // Stock: closes deliveries whose answer was lost, and the hourly expiry reminders.
    require("./services/stockService").start();
    // Vouchers: closes DM batches whose answer was lost.
    require("./services/voucherService").start();
    // Supporters: the tables (the shop seeds them on its first start).
    require("./services/supporterService").start();
    // CTVs: the table (the shop seeds it from the CTV role on its first start).
    require("./services/resellerService").start();
    // Staff access: expires sessions, re-checks the Staff role every 10 minutes.
    require("./services/staffService").start();
    // Owner sign-in by device: expires waiting approvals, forgets devices unused for 30 days.
    require("./services/ownerAccess").start();
    // Tools → Video downloader: finished files are deleted after an hour (and leftovers at boot).
    require("./services/videoDownloader").start();
    // CLI access keys: expires waiting requests and keys whose time ran out.
    require("./services/cliAccess").start();
    // Messages: the server map (channels, roles) from ArnTo-assistant, once a day.
    require("./services/botMessages").start();
    // Webhooks: the shop server's webhooks from ArnTo-assistant, once a day.
    require("./services/webhookMessages").start();
    // Customer projects: their bot's and customer's Discord names, once a day (04:00 VN).
    require("./services/customerProjects").start();
    // The customer role: everyone using the bot service has it, hourly.
    require("./services/customerRole").start();
    // Server Check: a link ends by itself a week after it was made, hourly.
    require("./services/serverCheckService").start();
};

/**
 * Nothing runs until this panel knows it is the one in charge:
 *   1. load its epoch; on the first boot after a move, adopt the new one and
 *      fix the node records (panelMigration.finalizeIncoming)
 *   2. claim every agent at that epoch — an agent that already follows a
 *      newer panel fences this one, and then nothing below starts
 *   3. start the background services
 */
const bootstrap = async () => {
    await panelLease.load();
    let incoming = null;
    try {
        incoming = await panelMigration.finalizeIncoming();
    } catch (err) {
        console.error("[Move] Could not finish taking over:", err.message);
    }
    // Callbacks registered before per-project keys get their owner written down,
    // so they reach their project on the Discord bus without any address.
    await require("./services/callbackService").stampOwners().catch((err) =>
        console.error("[Panel] Could not record callback owners:", err.message),
    );
    // Panel domains from before they belonged to a node: they point at this one.
    await require("./services/panelDomains").normalize(process.env.PANEL_NODE_ID).catch((err) =>
        console.error("[Panel] Could not assign legacy domains to this node:", err.message),
    );

    const claims = await panelLease.claimAll();
    const missed = claims.filter((c) => !c.ok);
    if (missed.length) {
        console.warn(`[Panel] Lease not confirmed by: ${missed.map((c) => `${c.name} (${c.error})`).join(", ")}`);
    }

    if (!lifecycle.activate()) {
        console.error("[Panel] A newer panel controls the nodes — background services NOT started.");
        return;
    }
    console.log(`[Panel] Active at epoch ${panelLease.current()}`);
    require("./services/panelLog").add(
        "system",
        `Panel started — active at epoch **${panelLease.current()}** (v${require("../package.json").version}, node \`${process.env.PANEL_NODE_ID}\`)`,
    );
    startBackgroundServices();
    // nginx rate limits on every node, and the panel's vhosts in the layout their
    // agent renders now — after a move, the follow-up below rewrites the vhosts.
    require("./services/nginxLimits").start({ syncPanelSites: !incoming });

    if (incoming) {
        panelMigration.followUp(incoming).catch((err) => console.error("[Move] Follow-up failed:", err.message));
    }
};

// ─────────────────────────────────────────────────────────────────────────────
//  Listen
// ─────────────────────────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT) || 3000;
const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(
        `[Server] Bot Panel running on port ${PORT} (${process.env.NODE_ENV || "development"})`,
    );
    bootstrap().catch((err) => console.error("[Panel] Startup failed:", err.message));
});

// Interactive terminal (WebSocket upgrade on /api/term)
termService.attachTermServer(server);

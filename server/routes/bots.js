const express = require("express");
const router = express.Router();

// This router runs no shell and touches no filesystem: every project operation
// is relayed to the agent on the project's node (see services/executor.js).
const db = require("../db");
const executor = require("../services/executor");
const history = require("../services/historyService");
const schedulerService = require("../services/schedulerService");
const nodeService = require("../services/nodeService");
const nodeReleases = require("../services/nodeReleases");
const staleCopies = require("../services/staleCopies");
const customerProjects = require("../services/customerProjects");
const customerRetire = require("../services/customerRetire");
const restartGuard = require("../services/restartGuardService");
const panelLog = require("../services/panelLog");
const githubUrl = require("../utils/githubUrl");
const { createNotification } = require("./notifications");

// ─── Restart rate limiter ───────────────────────────────────────────────────
// Tracks timestamps of recent restart attempts per bot id.
// If a bot is restarted >= 5 times within 60 s it is auto-stopped.
const RESTART_WINDOW_MS = 60_000;
const RESTART_MAX = 5;
const restartTimestamps = new Map(); // botId → number[]

/**
 * Record a restart attempt and return true if the bot should be force-stopped.
 * @param {string} botId
 */
const shouldAutoStop = (botId) => {
    const now = Date.now();
    const cutoff = now - RESTART_WINDOW_MS;
    const times = (restartTimestamps.get(botId) || []).filter((t) => t > cutoff);
    times.push(now);
    restartTimestamps.set(botId, times);
    return times.length >= RESTART_MAX;
};

// ─── Website helpers ─────────────────────────────────────────────────────────

// static    — files only, no process: http-server without a domain, nginx with one
// fullstack — PM2 runs the API; nginx serves the dist folder and proxies /api
// api       — PM2 runs the app; nginx proxies every path to it, no dist folder
//             (2026-11-11: pokezone-api has no frontend, and as full-stack every
//             path outside /api was a 500 from a dist folder that does not exist)
const WEBSITE_MODES = ["static", "fullstack", "api"];
// The modes with a PM2 app behind nginx — a site can switch between these two.
const APP_MODES = ["fullstack", "api"];

const validPort = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;

/** What is wrong with a new website's config (create / import), or null. */
const websiteConfigError = (wc) => {
    if (!wc) return "websiteConfig is required for websites";
    const mode = wc.mode || "static";
    if (!WEBSITE_MODES.includes(mode)) return `Unknown website mode "${mode}"`;
    if (mode === "fullstack" && !wc.distFolder) return "websiteConfig.distFolder is required for full-stack websites";
    if (APP_MODES.includes(mode) && !validPort(parseInt(wc.apiPort, 10)))
        return `websiteConfig.apiPort is required for ${mode === "api" ? "API" : "full-stack"} websites`;
    return null;
};

/**
 * Assign a port for a website project on the target node.
 * Uses the user-supplied port or auto-assigns a free one on that node.
 * @returns {Promise<number>}
 */
const assignPort = async (requestedPort, nodeId = null) => {
    if (requestedPort) {
        const port = parseInt(requestedPort, 10);
        if (isNaN(port) || port < 1 || port > 65535)
            throw new Error("Invalid port number");
        return port;
    }
    return executor.findFreePortOn(nodeId, 3000, 9000);
};

/**
 * Apply the correct serving infrastructure for a website project — on
 * whichever node the bot lives (executor routes nginx/UFW/PM2 calls):
 *   - static, no domain → http-server via PM2 on wc.port (works with IP:port)
 *   - static, domain    → nginx on port 80 for domain access
 *   - fullstack         → nginx on wc.port (+ port 80 if domain is set)
 *   - api               → the same, every path proxied to the app
 *
 * @param {Object} bot - Full bot record (must have pm2Name, nodeId, websiteConfig)
 */
const applyWebsiteInfra = async (bot) => {
    const wc = bot.websiteConfig;

    if (wc.mode === "static" && !wc.domain) {
        // http-server mode: runs as a PM2 process, no nginx needed
        await executor.startHttpServer(bot, wc.distFolder, wc.port);
        await executor.ufwOpenPort(bot, wc.port);
        return;
    }

    // nginx mode: static+domain (listen 80) or fullstack/api (listen wc.port)
    await executor.nginxWriteConfig(bot, {
        mode: wc.mode,
        port: wc.port,
        apiPort: wc.apiPort || null,
        distFolder: wc.distFolder,
        domain: wc.domain || null,
        extraConfig: wc.extraNginxConfig || null,
        // Per-address limits in nginx: on unless the owner turned them off (sites from before have no flag).
        rateLimit: wc.rateLimit !== false,
    });

    if (wc.mode === "static") {
        // Domain-based static site → nginx handles port 80
        await executor.ufwOpenPort(bot, 80);
    } else {
        await executor.ufwOpenPort(bot, wc.port);
        if (wc.domain && wc.port !== 80) {
            await executor.ufwOpenPort(bot, 80);
        }
    }

    // Restore SSL if it was previously configured — certbot detects the existing
    // cert and updates the nginx config without re-issuing, so this is safe to
    // call on every start/restart.
    if (wc.domain && wc.sslEnabled) {
        await executor.nginxEnableSSL(bot, wc.domain, null);
        await executor.ufwOpenPort(bot, 443);
    }
};

/**
 * Run a website build command in the project dir on its node.
 * The agent's /git/install runs an arbitrary command there, so build and
 * install share one endpoint.
 */
const runBuildCommand = async (bot, buildCommand) => {
    if (!buildCommand) return;
    await executor.installDeps(bot, buildCommand);
};

/**
 * Resolve the effective proxychains4 config for a given bot.
 * Returns the proxy config object if the global proxy is enabled AND the bot
 * has proxyEnabled === true. Returns null otherwise.
 */
const getProxyConf = async (bot) => {
    if (!bot.proxyEnabled) return null;
    const globalConf = await db.get("proxy_config");
    if (!globalConf || !globalConf.enabled) return null;
    return globalConf; // { type, host, port, username, password }
};

// ─────────────────────────────────────────────────────────────────────────────
//  Helpers
// ─────────────────────────────────────────────────────────────────────────────

// "Customer project" ticked on the New project form: body.customer =
// { enabled: true, botUserId? }. Checked BEFORE the clone, so a wrong bot id
// fails in a second instead of after minutes of cloning and installing.
// → null when fine, else the error to answer with.
const customerCheck = async (customer) => {
    if (!customer?.enabled) return null;
    try {
        await customerProjects.checkBotId(customer.botUserId);
        return null;
    } catch (err) {
        if (err.status) return err;
        throw err;
    }
};

// …and marked once the project exists. The project is already created, so a
// failure here never undoes it: the answer carries `customerError` and the
// owner finishes it in the project's Customer tab.
const markCustomer = async (botRecord, customer) => {
    if (!customer?.enabled) return botRecord;
    try {
        const r = await customerProjects.enable(botRecord._id, { botUserId: customer.botUserId || null });
        return r.bot || botRecord;
    } catch (err) {
        return { ...botRecord, customerError: err.message };
    }
};

// ─────────────────────────────────────────────────────────────────────────────
//  List & Read
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/bots/domains
 * Returns all website projects that have a custom domain configured.
 */
router.get("/domains", async (req, res, next) => {
    try {
        let bots = await db.find("bots");
        // Remote-view context: only domains hosted on the selected node
        if (req.node) {
            bots = bots.filter((b) => {
                try { return nodeService.resolveNodeId(b.nodeId) === req.nodeId; } catch { return false; }
            });
        }
        const domains = bots
            .filter((b) => b.projectType === "website" && b.websiteConfig?.domain)
            .map((b) => ({
                _id: b._id,
                name: b.name,
                domain: b.websiteConfig.domain,
                port: b.websiteConfig.port,
                mode: b.websiteConfig.mode,
                sslEnabled: b.websiteConfig.sslEnabled ?? false,
                pm2Name: b.pm2Name,
            }));
        res.json(domains);
    } catch (err) {
        next(err);
    }
});

/** Every project — only those on the selected node in the remote-view context. */
const botsInView = async (req) => {
    const bots = await db.find("bots");
    if (!req.node) return bots;
    return bots.filter((b) => {
        try { return nodeService.resolveNodeId(b.nodeId) === req.nodeId; } catch { return false; }
    });
};

// A static site has no process holding code: it is served from the checkout.
const isStaticSite = (bot) => bot.projectType === "website" && bot.websiteConfig?.mode === "static";

/** When the process running this project last started (pm2 pm_uptime), or null when none runs. */
const startedAtOf = (live) => (live?.status === "online" && live.uptime) || null;

/**
 * GET /api/bots/commits[?type=bots|website]
 * The commit every project runs (executor.gitHeads): { [botId]: … }. Not part
 * of GET /api/bots — that one is polled every 10 s, and this runs git in every
 * checkout; the Bots and Sites pages read it on their own, about once a
 * minute, each only for its own kind of project.
 */
router.get("/commits", async (req, res, next) => {
    try {
        const { type } = req.query;
        const bots = (await botsInView(req)).filter((b) =>
            type === "website" ? b.projectType === "website" : type === "bots" ? b.projectType !== "website" : true,
        );
        const withProcess = bots.filter((b) => !isStaticSite(b));
        const resolver = await executor.getStatusResolver(withProcess);
        const started = new Map(
            await Promise.all(withProcess.map(async (b) => [b._id, startedAtOf(await resolver.statusFor(b))])),
        );
        res.json(await executor.gitHeads(bots, (b) => started.get(b._id) ?? null));
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/bots
 * Returns all bots enriched with live PM2 status.
 */
router.get("/", async (req, res, next) => {
    try {
        // Remote-view context: only bots living on the selected node
        const bots = await botsInView(req);
        // One PM2 list fetch per node (local + each agent) instead of per bot
        const resolver = await executor.getStatusResolver(bots);
        const nodes = await nodeService.getNodes();
        const nodeNames = Object.fromEntries(nodes.map((n) => [n._id, n.name]));

        const enriched = await Promise.all(
            bots.map(async (bot) => {
                const live = await executor.getLiveStatus(bot, resolver);
                let nodeName = null;
                try { nodeName = nodeNames[nodeService.resolveNodeId(bot.nodeId)] || "unknown node"; } catch { /* PANEL_NODE_ID unset */ }
                return { ...bot, live, nodeName };
            }),
        );

        res.json(enriched);
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/bots/:id
 * Returns a single bot by _id with live status.
 */
router.get("/:id", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        const live = await executor.getLiveStatus(bot);
        let nodeName = null;
        try {
            const node = await db.findOne("nodes", { _id: nodeService.resolveNodeId(bot.nodeId) });
            nodeName = node?.name || "unknown node";
        } catch { /* PANEL_NODE_ID unset */ }
        res.json({ ...bot, live, nodeName });
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/bots/:id/history?range=1h|6h|24h|7d|30d
 * This bot's own CPU/memory history, recorded by samplerService from the PM2
 * numbers on its node. `up` is 1 for each sample where the process was online,
 * so a stopped stretch reads as a real gap in the chart instead of as 0% load.
 */
router.get("/:id/history", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });
        res.json(history.botHistory(bot._id, req.query.range));
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/bots/:id/commit
 * The commit this project runs — one entry of GET /api/bots/commits.
 */
router.get("/:id/commit", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });
        const startedAt = isStaticSite(bot) ? null : startedAtOf(await executor.getBotStatus(bot));
        const heads = await executor.gitHeads([bot], () => startedAt);
        res.json(heads[bot._id]);
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
//  Create Bot — clone from GitHub
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/bots
 * Clone a git repo, install deps, and register the bot in the DB.
 *
 * Body: {
 *   buyerID     string  — Discord user ID of the buyer
 *   botID       string  — Short unique slug for the bot (e.g. "mybot")
 *   name        string  — Display name
 *   repoUrl     string  — Git repository URL
 *   branch      string  — Git branch (default: "main")
 *   startScript string  — Start command (default: "npm start")
 *   installCommand string — Install command (optional, e.g. "npm install", "mvn install", empty to skip)
 *   expiresAt   string  — ISO date string (optional)
 *   groupId     string  — Group _id to assign (optional)
 *   maxMemory   string  — PM2 memory limit e.g. "300M", "1G" (optional)
 * }
 */
router.post("/", async (req, res, next) => {
    try {
        const {
            botID,
            name,
            repoUrl,
            branch = "main",
            startScript = "npm start",
            installCommand,
            expiresAt,
            groupId = null,
            maxMemory = null,
            currentPrice = null,
            tags = [],
            // Website-specific
            projectType = "discord",
            websiteConfig: rawWebsiteConfig,
            serviceConfig: rawServiceConfig,
        } = req.body;

        // buyerID identifies the CUSTOMER the project belongs to (a Discord id),
        // not a panel account — it is half of the {root}/{buyerID}/{botID} path.
        const { buyerID } = req.body;

        // Validate required fields
        if (!buyerID || !botID || !name || !repoUrl) {
            return res.status(400).json({
                error: "buyerID, botID, name, and repoUrl are required",
            });
        }
        if (projectType === "website") {
            const wcError = websiteConfigError(rawWebsiteConfig);
            if (wcError) return res.status(400).json({ error: wcError });
        }
        if (projectType === "service" && rawServiceConfig?.port) {
            const p = parseInt(rawServiceConfig.port, 10);
            if (isNaN(p) || p < 1 || p > 65535)
                return res.status(400).json({ error: "Invalid serviceConfig.port" });
        }
        const badCustomer = await customerCheck(req.body.customer);
        if (badCustomer) return res.status(badCustomer.status).json({ error: badCustomer.message });

        // Prevent duplicate botID under same buyer
        const existing = await db.findOne("bots", { buyerID, botID });
        if (existing) {
            return res.status(409).json({
                error: `Bot "${botID}" already exists for buyer "${buyerID}"`,
            });
        }

        // Decide which node this project lands on ("auto" → scheduler picks).
        // The remote-view context (X-Panel-Node) acts as the default target when
        // the form doesn't specify one explicitly.
        let placement;
        try {
            const requestedNodeId = req.body.nodeId || (req.node ? req.nodeId : null);
            placement = await schedulerService.pickNode({ requestedNodeId, projectType });
        } catch (schedErr) {
            return res.status(400).json({ error: schedErr.message });
        }
        const nodeId = placement.nodeId;
        console.log(`[Bots] Placement for "${botID}": node=${placement.nodeName} (${placement.reason})`);

        const isStaticWebsite = projectType === "website" && rawWebsiteConfig?.mode === "static";
        const nodeRef = { nodeId, buyerID, botID, projectType };

        // 1. Clone on the target node (the agent creates parent dirs itself)
        console.log(`[Bots] Cloning ${repoUrl} on node "${placement.nodeName}"`);
        await executor.cloneRepo(nodeRef, repoUrl, branch);

        // 2. Install dependencies (skip for static websites)
        if (!isStaticWebsite) {
            try {
                console.log(`[Bots] Installing deps for ${botID} on node "${placement.nodeName}"`);
                await executor.installDeps(nodeRef, installCommand);
            } catch (installErr) {
                await executor.fsDelete(nodeRef, "").catch(() => {});
                throw installErr;
            }
        }

        // 3. Build step (website only)
        let websiteConfig = null;
        let serviceConfig = null;
        if (projectType === "website") {
            const mode = rawWebsiteConfig.mode || "static";
            if (!isStaticWebsite && rawWebsiteConfig.buildCommand) {
                console.log(`[Bots] Running build command for ${botID}`);
                try {
                    // Agent /git/install runs any command in the project dir
                    await executor.installDeps(nodeRef, rawWebsiteConfig.buildCommand);
                } catch (buildErr) {
                    await executor.fsDelete(nodeRef, "").catch(() => {});
                    throw buildErr;
                }
            }
            const port = await assignPort(rawWebsiteConfig.port, nodeId);
            websiteConfig = {
                mode,
                port,
                apiPort: rawWebsiteConfig.apiPort ? parseInt(rawWebsiteConfig.apiPort, 10) : null,
                buildCommand: isStaticWebsite ? null : (rawWebsiteConfig.buildCommand || null),
                distFolder: mode === "api" ? null : (rawWebsiteConfig.distFolder || (isStaticWebsite ? "." : "dist")),
                domain: null,
                sslEnabled: false,
            };
        } else if (projectType === "service" && rawServiceConfig?.port) {
            serviceConfig = { port: parseInt(rawServiceConfig.port, 10) };
        }

        // 4. Save to DB
        const pm2Name = `${buyerID}-${botID}`;
        const botRecord = await db.create("bots", {
            buyerID,
            botID,
            name,
            repoUrl,
            branch,
            startScript,
            installCommand: installCommand !== undefined ? installCommand : "npm install --omit=dev",
            pm2Name,
            source: "git",
            localPath: null,
            nodeId,
            groupId,
            maxMemory,
            currentPrice,
            tags: Array.isArray(tags) ? tags : [],
            expiresAt: expiresAt ? new Date(expiresAt).getTime() : null,
            projectType,
            websiteConfig,
            serviceConfig,
            createdAt: Date.now(),
        });

        // 5. Post-creation infra (on whichever node the project landed)
        if (projectType === "website") {
            await applyWebsiteInfra(botRecord);
            console.log(`[Bots] Website infra applied for "${name}" on port ${websiteConfig.port}`);
        } else if (projectType === "service" && serviceConfig?.port) {
            await executor.ufwOpenPort(botRecord, serviceConfig.port);
            console.log(`[Bots] UFW opened port ${serviceConfig.port} for service "${name}"`);
        }

        console.log(`[Bots] Created ${projectType} "${name}" (${pm2Name})`);
        res.status(201).json(await markCustomer(botRecord, req.body.customer));
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
//  Import Local Folder
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/bots/import-local
 * Register a bot from an existing folder on the server (no git clone).
 * The folder may still be a git repo — git pull on update will work normally.
 *
 * Body: {
 *   buyerID     string  — Discord user ID of the buyer
 *   botID       string  — Short unique slug
 *   name        string  — Display name
 *   localPath   string  — Absolute path to the folder on the server
 *   startScript string  — Start command (default: "npm start")
 *   installCommand string — Install command (optional, empty to skip)
 *   expiresAt   string  — ISO date string (optional)
 *   groupId     string  — Group _id (optional)
 *   maxMemory   string  — PM2 memory limit (optional)
 * }
 */
router.post("/import-local", async (req, res, next) => {
    try {
        const {
            botID,
            name,
            localPath,
            startScript = "npm start",
            installCommand,
            expiresAt,
            groupId = null,
            maxMemory = null,
            currentPrice = null,
            tags = [],
            projectType = "discord",
            websiteConfig: rawWebsiteConfig,
            serviceConfig: rawServiceConfig,
        } = req.body;

        const { buyerID } = req.body;

        if (!buyerID || !botID || !name || !localPath) {
            return res.status(400).json({
                error: "buyerID, botID, name, and localPath are required",
            });
        }
        if (projectType === "website") {
            const wcError = websiteConfigError(rawWebsiteConfig);
            if (wcError) return res.status(400).json({ error: wcError });
        }
        if (projectType === "service" && rawServiceConfig?.port) {
            const p = parseInt(rawServiceConfig.port, 10);
            if (isNaN(p) || p < 1 || p > 65535)
                return res.status(400).json({ error: "Invalid serviceConfig.port" });
        }
        const badCustomer = await customerCheck(req.body.customer);
        if (badCustomer) return res.status(badCustomer.status).json({ error: badCustomer.message });

        // The folder lives on the panel's own node. Ask that node's agent whether
        // it exists AND is inside its allowlist — a path outside BOTS/SITES_ROOT_DIR
        // needs to be listed in the agent's EXTRA_ROOTS or nothing can manage it.
        const importRef = { nodeId: nodeService.panelNodeId(), source: "local", localPath };
        try {
            if (!(await executor.fsExists(importRef))) {
                return res.status(400).json({
                    error: `Path "${localPath}" does not exist on the panel's node`,
                });
            }
        } catch (err) {
            return res.status(400).json({
                error: `Cannot use "${localPath}": ${err.message}`,
            });
        }

        // Prevent duplicate botID under same buyer
        const existing = await db.findOne("bots", { buyerID, botID });
        if (existing) {
            return res.status(409).json({
                error: `Bot "${botID}" already exists for buyer "${buyerID}"`,
            });
        }

        // Run install command if provided (skip if explicitly empty/null or static website)
        const isStaticWebsite = projectType === "website" && rawWebsiteConfig?.mode === "static";
        if (!isStaticWebsite && installCommand !== null && installCommand !== "") {
            console.log(`[Bots] Installing deps for local bot ${botID}`);
            await executor.installDeps(importRef, installCommand);
        }

        // Build step (website only, skip for static)
        let websiteConfig = null;
        if (projectType === "website") {
            const mode = rawWebsiteConfig.mode || "static";
            if (mode !== "static" && rawWebsiteConfig.buildCommand) {
                await executor.installDeps(importRef, rawWebsiteConfig.buildCommand);
            }
            const port = await assignPort(rawWebsiteConfig.port);
            websiteConfig = {
                mode,
                port,
                apiPort: rawWebsiteConfig.apiPort ? parseInt(rawWebsiteConfig.apiPort, 10) : null,
                buildCommand: mode === "static" ? null : (rawWebsiteConfig.buildCommand || null),
                distFolder: mode === "api" ? null : (rawWebsiteConfig.distFolder || (mode === "static" ? "." : "dist")),
                domain: null,
                sslEnabled: false,
            };
        }

        // Build serviceConfig
        let serviceConfig = null;
        if (projectType === "service" && rawServiceConfig?.port) {
            serviceConfig = {
                port: parseInt(rawServiceConfig.port, 10),
                startCommand: rawServiceConfig.startCommand || null,
            };
        }

        // Check if it's a git repo (for informational field)
        const { repoUrl, branch } = await executor.gitInfo(importRef);

        const pm2Name = `${buyerID}-${botID}`;
        const botRecord = await db.create("bots", {
            buyerID,
            botID,
            name,
            repoUrl,
            branch,
            startScript,
            installCommand: installCommand !== undefined ? installCommand : null,
            pm2Name,
            source: "local",
            localPath,
            // Imported folders physically live on the panel's machine, which is
            // an ordinary node — the import is registered against it.
            nodeId: importRef.nodeId,
            groupId,
            maxMemory,
            currentPrice,
            tags: Array.isArray(tags) ? tags : [],
            expiresAt: expiresAt ? new Date(expiresAt).getTime() : null,
            projectType,
            websiteConfig,
            serviceConfig,
            createdAt: Date.now(),
        });

        if (projectType === "website") {
            await applyWebsiteInfra(botRecord);
        }
        if (projectType === "service" && serviceConfig?.port) {
            await executor.ufwOpenPort(botRecord, serviceConfig.port);
        }

        console.log(`[Bots] Imported local ${projectType} "${name}" (${pm2Name}) from ${localPath}`);
        res.status(201).json(await markCustomer(botRecord, req.body.customer));
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
//  Update Metadata
// ─────────────────────────────────────────────────────────────────────────────

/**
 * PUT /api/bots/:id
 * Update editable metadata fields.
 *
 * Body: { name?, expiresAt?, startScript?, installCommand?, groupId?, maxMemory? }
 */
router.put("/:id", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        const { name, expiresAt, startScript, installCommand, groupId, maxMemory, currentPrice, tags } = req.body;

        const updates = {};
        if (name !== undefined) updates.name = name;
        // A customer project whose name follows its bot on Discord stops following
        // it once the owner names it by hand — the daily sync would undo the name.
        if (name !== undefined && name !== bot.name && bot.customer?.syncName) {
            updates.customer = { ...bot.customer, syncName: false };
        }
        if (startScript !== undefined) updates.startScript = startScript;
        if (installCommand !== undefined) updates.installCommand = installCommand || null;
        if (groupId !== undefined) updates.groupId = groupId;
        if (maxMemory !== undefined) updates.maxMemory = maxMemory || null;
        if (currentPrice !== undefined) updates.currentPrice = currentPrice || null;
        if (tags !== undefined) updates.tags = Array.isArray(tags) ? tags : [];
        if (expiresAt !== undefined) {
            const newExpiry = expiresAt ? new Date(expiresAt).getTime() : null;
            updates.expiresAt = newExpiry;
            // Expiry changed → clear warning history so milestones re-fire as the
            // new deadline approaches (and don't linger from the old one).
            if (newExpiry !== bot.expiresAt) updates.warnedHours = [];
        }

        const updated = await db.findOneAndUpdate(
            "bots",
            { _id: req.params.id },
            updates,
        );

        if (expiresAt !== undefined && (!bot.expiresAt || new Date(expiresAt).getTime() !== bot.expiresAt)) {
            await createNotification(`Bot "${bot.name}" expiry was extended.`, "extend");
            // Renewed (or cut short): the customer role follows at once, not at the next hourly pass.
            if (bot.customer?.enabled) require("../services/customerRole").syncSoon();
        }

        // If maxMemory changed and the bot is running, apply the new limit live
        if (maxMemory !== undefined) {
            const live = await executor.getBotStatus(bot);
            if (live.status === "online") {
                await executor.setMemoryLimit(bot, maxMemory || null);
            }
        }

        res.json(updated);
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/bots/:id/repo-url/sync
 * The record's repoUrl follows the checkout: the repo its origin names now.
 *
 * "Pull & update" pulls the checkout's origin, but Move and Rebuild from git
 * clone bot.repoUrl. Once a repo is transferred or renamed on GitHub and the
 * checkouts are pointed at it (2026-12-16: the owner's repos left KhaiClone
 * for an org), the records still named the old repo — a fresh clone only
 * worked through GitHub's redirect, which dies when that name is taken again.
 * The panel had no way to change repoUrl for a project that is not a
 * customer's (Repos → "Update repo URL" only knows the customer org).
 *
 * Only owner/name change: the URL keeps its form and SSH host alias, because
 * the agent clones an https://github.com/… URL by turning it into git@github.com:…
 * Anything not on GitHub is left alone. Credentials in an https origin never
 * reach the record (githubUrl.rewrite drops them).
 */
router.post("/:id/repo-url/sync", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });
        if (!githubUrl.parse(bot.repoUrl)) {
            return res.status(409).json({ error: "This project's repo URL is not a GitHub URL — nothing to follow" });
        }

        const { repoUrl: origin } = await executor.gitInfo(bot);
        if (!origin) {
            return res.status(409).json({ error: "Could not read the checkout's origin — is the node online and the folder a git repository?" });
        }
        const now = githubUrl.parse(origin);
        if (!now) return res.status(409).json({ error: "The checkout's origin is not a GitHub repo — the repo URL was left as it is" });

        const repoUrl = githubUrl.rewrite(bot.repoUrl, now.owner, now.name);
        if (repoUrl === bot.repoUrl) {
            return res.json({ message: "The repo URL already matches the checkout's origin", changed: false, repoUrl });
        }
        await db.findOneAndUpdate("bots", { _id: bot._id }, { repoUrl });
        panelLog.add("owner", `Owner set the repo URL of "${bot.name}" to ${repoUrl}, its checkout's origin (was ${bot.repoUrl})`);
        res.json({ message: `Repo URL updated to ${repoUrl}`, changed: true, repoUrl, previous: bot.repoUrl });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
//  Node.js version
// ─────────────────────────────────────────────────────────────────────────────

const NODE_VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * GET /api/bots/:id/node-versions
 * What the version picker offers: the project's pin, the system node and the
 * versions already unpacked on the project's node, plus the newest release of
 * each major line from nodejs.org.
 */
router.get("/:id/node-versions", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        const [onNode, available] = await Promise.all([
            executor.nodeVersionsFor(bot),
            nodeReleases.latestPerMajor(),
        ]);
        res.json({ current: bot.nodeVersion || null, ...onNode, available });
    } catch (err) {
        next(err);
    }
});

/**
 * PUT /api/bots/:id/node-version   body: { nodeVersion: "20.18.1" | null }
 * Pin the project to an exact Node version, or back to the system node (null).
 * The version is downloaded onto the project's node BEFORE the record changes,
 * so a version that cannot be installed is never saved. A running project is
 * restarted onto it; a stopped one stays stopped and uses it on its next start.
 */
router.put("/:id/node-version", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        const raw = req.body.nodeVersion;
        const nodeVersion = raw ? String(raw).trim().replace(/^v/, "") : null;
        if (nodeVersion && !NODE_VERSION_RE.test(nodeVersion)) {
            return res.status(400).json({ error: `"${raw}" is not an exact Node version such as 20.18.1` });
        }

        let downloaded = false;
        if (nodeVersion) downloaded = !!(await executor.installNodeVersion(bot, nodeVersion)).downloaded;

        const updated = await db.findOneAndUpdate("bots", { _id: bot._id }, { nodeVersion });

        // A static site is served by nginx or the agent's http-server — its pin
        // only matters to its build command, so there is nothing to restart.
        const servedStatic = bot.projectType === "website" && bot.websiteConfig?.mode === "static";
        let restarted = false;
        if (!servedStatic && (bot.nodeVersion || null) !== nodeVersion) {
            const live = await executor.getLiveStatus(bot);
            if (live.status === "online") {
                await executor.startBot(updated, await getProxyConf(updated));
                restarted = true;
            }
        }

        await createNotification(
            `"${bot.name}" now uses ${nodeVersion ? `Node v${nodeVersion}` : "the system Node"}.`,
            "info",
        );
        res.json({ bot: updated, restarted, downloaded });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
//  Delete Bot
// ─────────────────────────────────────────────────────────────────────────────

/**
 * DELETE /api/bots/:id
 * Stop the bot, remove from PM2, optionally delete source directory, remove DB record.
 * NOTE: local-sourced bots are NOT deleted from disk.
 */
router.delete("/:id", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        // Stop & unregister from PM2 (on whichever node the bot lives)
        await executor.deleteBot(bot);

        // Project-type cleanup (on whichever node the project lives)
        if (bot.projectType === "website" && bot.websiteConfig) {
            await executor.nginxRemoveConfig(bot);
            // Static+domain uses nginx on port 80 (shared — don't close it)
            const isStaticWithDomain = bot.websiteConfig.mode === "static" && bot.websiteConfig.domain;
            if (!isStaticWithDomain) {
                await executor.ufwClosePort(bot, bot.websiteConfig.port);
            }
        } else if (bot.projectType === "service" && bot.serviceConfig?.port) {
            await executor.ufwClosePort(bot, bot.serviceConfig.port);
        }

        // Only delete source files for git-managed bots
        if (bot.source !== "local") {
            await executor.removeBotFiles(bot);
        }

        // A customer project's channels, webhooks, keys and repo are written
        // down before the record that knows them goes (never throws).
        await customerRetire.retire(bot, { reason: "deleted" });

        // Remove from DB
        await db.findOneAndDelete("bots", { _id: req.params.id });

        console.log(`[Bots] Deleted ${bot.projectType || "discord"} "${bot.name}" (${bot.pm2Name})`);
        res.json({ message: `Bot "${bot.name}" deleted successfully` });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
//  Migrate to another node
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Bring a project up on the node its record names — the last step of a move.
 * A fullstack site needs both halves: nginx in front AND its PM2 app.
 * `start: false` sets up only what the Start button does not (nginx, UFW), so
 * pressing Start later finishes the job.
 */
const bringUp = async (bot, { start = true } = {}) => {
    const wc = bot.projectType === "website" ? bot.websiteConfig : null;
    if (wc?.mode === "static") {
        if (start) await applyWebsiteInfra(bot); // http-server or nginx — that IS the start
        return;
    }
    if (wc) await applyWebsiteInfra(bot);
    if (bot.projectType === "service" && bot.serviceConfig?.port) await executor.ufwOpenPort(bot, bot.serviceConfig.port);
    if (start) await executor.startBot(bot, await getProxyConf(bot));
};

/**
 * Forced move off a node that does not answer. Its files are out of reach, so
 * the project is rebuilt on the target from its git repo instead. Everything
 * git does not track stays behind — the .env (unless `env` is given), databases,
 * uploads. The old copy is still in that node's PM2 list: staleCopies stops it
 * the moment the node answers again, so it never runs alongside this one.
 */
const rebuildFromGit = async (bot, targetNode, { env, start }) => {
    if (!bot.repoUrl) {
        const err = new Error(
            `"${bot.name}" has no git repository to rebuild from — its files exist only on the offline node. ` +
                "Bring that node back to move it, or delete the project and create it again.",
        );
        err.status = 400;
        throw err;
    }

    const fromNodeId = nodeService.resolveNodeId(bot.nodeId);
    // A rebuild is a fresh clone at the standard {root}/{buyerID}/{botID}: a
    // local import's absolute path belonged to the old machine.
    const changes = { nodeId: targetNode._id };
    if (bot.source === "local") Object.assign(changes, { source: "git", localPath: null });
    // Egress "through the node it runs on" meant its native IP; pointing at the
    // dead node now would cut the project off the internet.
    if (bot.egressNodeId && nodeService.resolveNodeId(bot.egressNodeId) === fromNodeId) changes.egressNodeId = "";
    const moved = { ...bot, ...changes };
    const isStatic = bot.projectType === "website" && bot.websiteConfig?.mode === "static";
    const envGiven = typeof env === "string" && env.trim() !== "";

    console.log(`[Bots] Rebuilding "${bot.name}" from git on "${targetNode.name}" — its node does not answer`);
    // A leftover folder of this same project (an earlier move) makes the clone refuse.
    await executor.removeBotFiles(moved);
    await executor.cloneRepo(moved, bot.repoUrl, bot.branch || "main");
    try {
        if (envGiven) await executor.fsWrite(moved, ".env", env);
        if (!isStatic) await executor.installDeps(moved, bot.installCommand);
        if (bot.projectType === "website" && !isStatic) await runBuildCommand(moved, bot.websiteConfig.buildCommand);
    } catch (err) {
        await executor.removeBotFiles(moved).catch(() => {});
        throw err;
    }

    const updated = await db.findOneAndUpdate("bots", { _id: bot._id }, changes);
    // A node record that is already gone can never be swept — nothing to remember.
    if (await db.findOne("nodes", { _id: fromNodeId })) await staleCopies.add(bot, fromNodeId);
    await staleCopies.forget(bot._id, targetNode._id);

    // The move itself is done and recorded; a failed start is reported, not rolled back.
    let startError = null;
    try {
        await bringUp(updated, { start });
    } catch (err) {
        startError = err.message;
    }

    await createNotification(`"${bot.name}" was rebuilt from git on "${targetNode.name}" — its old node did not answer.`, "info");
    console.log(`[Bots] Rebuilt "${bot.name}" on "${targetNode.name}"${startError ? ` (start failed: ${startError})` : ""}`);

    const notes = [
        envGiven ? ".env written." : "No .env was given — set it in the Environment tab.",
        changes.egressNodeId === "" ? "Its egress proxy pointed at the old node and was reset to the new node's own IP." : null,
        "The old copy is stopped automatically if that node comes back.",
    ].filter(Boolean);
    const head = startError
        ? `Rebuilt on "${targetNode.name}", but starting it failed: ${startError}`
        : `Rebuilt on "${targetNode.name}"${start ? " and started" : " — left stopped"}.`;
    return { message: `${head} ${notes.join(" ")}`, bot: updated, rebuilt: true, startError };
};

/**
 * POST /api/bots/:id/migrate   body: { targetNodeId, force?, env?, start? }
 * Move a project (with all its data, keeping .git) to another node:
 *   stop source → archive → extract on target → reinstall → start → clean source.
 * The DB record only flips its nodeId on success; on failure the source is
 * left intact and restarted.
 *
 * The copy needs the source node to answer. When it does not, the move is
 * refused with code SOURCE_OFFLINE — or, with `force`, rebuilt from git on the
 * target (rebuildFromGit; `env` is written as its .env, `start: false` leaves
 * it stopped).
 */
router.post("/:id/migrate", async (req, res, next) => {
    const os = require("os");
    const path2 = require("path");
    let tmpPath = null;
    let sourceStopped = false;
    let bot = null;

    try {
        bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        const { targetNodeId, force = false } = req.body;
        if (!targetNodeId) return res.status(400).json({ error: "targetNodeId is required" });

        const currentNodeId = nodeService.resolveNodeId(bot.nodeId);
        if (nodeService.resolveNodeId(targetNodeId) === currentNodeId) {
            return res.status(400).json({ error: "Target node is the same as the current node" });
        }

        // The target must exist, be enabled, and answer right now
        const target = await nodeService.getNode(targetNodeId); // throws if unknown
        if (target.enabled === false) return res.status(400).json({ error: `Node "${target.name}" is disabled` });
        const healthy = await nodeService.checkNodeHealth(target);
        if (!healthy) return res.status(400).json({ error: `Node "${target.name}" is offline — cannot migrate there` });

        // The source must answer too, or there is nothing to copy from.
        const source = await db.findOne("nodes", { _id: currentNodeId });
        if (!source || !(await nodeService.checkNodeHealth(source))) {
            if (force) return res.json(await rebuildFromGit(bot, target, { env: req.body.env, start: req.body.start !== false }));
            return res.status(409).json({
                error: `Node "${source?.name || currentNodeId}" is offline — its files cannot be copied.` +
                    (bot.repoUrl ? " It can be rebuilt from git on the target instead." : " It has no git repository to rebuild from."),
                code: "SOURCE_OFFLINE",
                canRebuild: !!bot.repoUrl,
            });
        }

        const sourceRef = { ...bot }; // nodeId = current
        const targetRef = { ...bot, nodeId: targetNodeId };
        const isStaticNoDomain = bot.projectType === "website" && bot.websiteConfig?.mode === "static" && !bot.websiteConfig?.domain;

        // 1. Stop on source (+ tear down its nginx/UFW), keep files for now
        try {
            if (bot.projectType === "website" && bot.websiteConfig) {
                await executor.nginxRemoveConfig(sourceRef).catch(() => {});
                await executor.deleteBot(sourceRef).catch(() => {}); // stops http-server if any
                const isStaticDomain = bot.websiteConfig.mode === "static" && bot.websiteConfig.domain;
                if (!isStaticDomain) await executor.ufwClosePort(sourceRef, bot.websiteConfig.port).catch(() => {});
            } else {
                await executor.deleteBot(sourceRef).catch(() => {});
                if (bot.projectType === "service" && bot.serviceConfig?.port) {
                    await executor.ufwClosePort(sourceRef, bot.serviceConfig.port).catch(() => {});
                }
            }
            sourceStopped = true;
        } catch (e) {
            throw new Error(`Failed to stop the project on the source node: ${e.message}`);
        }

        // 2. Archive source → panel temp file (skip node_modules when reinstallable)
        const excludeNodeModules = !!bot.installCommand;
        tmpPath = path2.join(os.tmpdir(), `migrate-${bot._id}-${Date.now()}.tar.gz`);
        console.log(`[Bots] Migrating "${bot.name}" ${currentNodeId} → ${targetNodeId} (archiving…)`);
        await executor.archiveToFile(sourceRef, tmpPath, { excludeNodeModules });

        // 3. Extract onto the target
        console.log(`[Bots] Migrating "${bot.name}" (restoring on target…)`);
        await executor.extractFromFile(targetRef, tmpPath, { clear: true });

        // 4. Reinstall deps on target (node_modules was excluded) + rebuild websites
        if (excludeNodeModules && !isStaticNoDomain) {
            console.log(`[Bots] Migrating "${bot.name}" (installing deps on target…)`);
            await executor.installDeps(targetRef, bot.installCommand);
        }
        if (bot.projectType === "website" && bot.websiteConfig?.mode !== "static") {
            await runBuildCommand(targetRef, bot.websiteConfig.buildCommand);
        }

        // 5. Flip the DB record to the new node. The extract above replaced any
        //    copy a forced move once left on it, so that is no longer stale.
        const updated = await db.findOneAndUpdate("bots", { _id: bot._id }, { nodeId: targetNodeId });
        await staleCopies.forget(bot._id, nodeService.resolveNodeId(targetNodeId));

        // 6. Start on the target
        await bringUp(updated);

        // 7. Clean up the source node's files (target is confirmed running).
        //    Local-imported folders live at a user-managed path — never delete
        //    them, same as the DELETE route.
        if (bot.source !== "local") {
            await executor.removeBotFiles(sourceRef).catch((e) => console.warn(`[Bots] Source cleanup warning: ${e.message}`));
        }

        await createNotification(`"${bot.name}" was migrated to a new node.`, "info");
        console.log(`[Bots] Migrated "${bot.name}" → ${targetNodeId}`);
        res.json({ message: "Migration complete", bot: updated });
    } catch (err) {
        // Rollback: DB was not changed unless we reached step 5; try to bring the
        // source back online so the user isn't left with a stopped project.
        if (bot && sourceStopped) {
            try {
                const still = await db.findOne("bots", { _id: bot._id });
                if (still && nodeService.resolveNodeId(still.nodeId) === nodeService.resolveNodeId(bot.nodeId)) {
                    await bringUp(bot).catch(() => {});
                }
            } catch { /* best-effort restore */ }
        }
        next(err);
    } finally {
        if (tmpPath) { try { require("fs").rmSync(tmpPath, { force: true }); } catch { /* ignore */ } }
    }
});

// ─────────────────────────────────────────────────────────────────────────────
//  Process Control
// ─────────────────────────────────────────────────────────────────────────────

/** POST /api/bots/:id/start */
router.post("/:id/start", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        if (bot.expiresAt && bot.expiresAt <= Date.now()) {
            return res.status(403).json({ error: "Bot is expired. Please extend to start." });
        }

        // Owner is reviving it: forget any crash-loop history and clear the mark
        // so the restart-loop guard starts its window fresh.
        await restartGuard.clear(bot._id);

        // Static website: rebuild if needed, then start via http-server or nginx
        if (bot.projectType === "website" && bot.websiteConfig?.mode === "static") {
            const wc = bot.websiteConfig;
            await runBuildCommand(bot, wc.buildCommand);
            await applyWebsiteInfra(bot);
            await createNotification(`Website "${bot.name}" was started.`, "start");
            const output = wc.domain ? "nginx config applied" : "http-server started";
            return res.json({ message: "Website started", output });
        }

        // Discord bot or fullstack website: use PM2 (routed to the bot's node)
        const proxyConf = await getProxyConf(bot);
        const output = await executor.startBot(bot, proxyConf);
        await createNotification(`Bot "${bot.name}" was started.`, "start");
        res.json({ message: "Bot started", output });
    } catch (err) {
        next(err);
    }
});

/** POST /api/bots/:id/stop */
router.post("/:id/stop", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        if (bot.projectType === "website" && bot.websiteConfig?.mode === "static") {
            if (bot.websiteConfig.domain) {
                // Domain mode: remove nginx config
                await executor.nginxRemoveConfig(bot);
            } else {
                // http-server mode: stop PM2 process
                await executor.stopBot(bot);
            }
            await createNotification(`Website "${bot.name}" was stopped.`, "stop");
            return res.json({ message: "Website stopped" });
        }

        const output = await executor.stopBot(bot);
        await createNotification(`Bot "${bot.name}" was stopped.`, "stop");
        res.json({ message: "Bot stopped", output });
    } catch (err) {
        next(err);
    }
});

/**
 * PUT /api/bots/:id/website-config
 * Update website infrastructure settings (mode, port, apiPort, distFolder, buildCommand).
 * Re-applies nginx config and adjusts UFW ports automatically.
 *
 * Body: { mode?, port?, apiPort?, distFolder?, buildCommand? }
 * mode switches only between "fullstack" and "api" — both a PM2 app behind
 * nginx, so only the vhost changes. Static ↔ app would change what runs.
 */
router.put("/:id/website-config", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });
        if (bot.projectType !== "website") return res.status(400).json({ error: "Only website projects support this" });

        const wc = bot.websiteConfig;
        const { mode, port, apiPort, distFolder, buildCommand, extraNginxConfig, rateLimit } = req.body;

        const newMode = mode || wc.mode;
        if (newMode !== wc.mode && !(APP_MODES.includes(wc.mode) && APP_MODES.includes(newMode)))
            return res.status(400).json({ error: "Only a full-stack site can switch to API only, and back" });

        const newPort = port ? parseInt(port, 10) : wc.port;
        if (isNaN(newPort) || newPort < 1 || newPort > 65535)
            return res.status(400).json({ error: "Invalid port" });

        const newApiPort = apiPort ? parseInt(apiPort, 10) : wc.apiPort;
        if (APP_MODES.includes(newMode) && !validPort(newApiPort))
            return res.status(400).json({ error: "A valid API port is required for this mode" });

        // An API site keeps the folder it had (unused) so switching back restores
        // it; one created as API has none, and becomes full-stack with "dist".
        const newDistFolder = distFolder?.trim() || wc.distFolder || (newMode === "fullstack" ? "dist" : null);
        const newBuildCommand = buildCommand !== undefined ? (buildCommand.trim() || null) : wc.buildCommand;
        const newExtraNginx = extraNginxConfig !== undefined ? (extraNginxConfig.trim() || null) : (wc.extraNginxConfig || null);
        const newRateLimit = rateLimit !== undefined ? rateLimit !== false : wc.rateLimit !== false;
        const newWc = { ...wc, mode: newMode, port: newPort, apiPort: newApiPort, distFolder: newDistFolder, buildCommand: newBuildCommand, extraNginxConfig: newExtraNginx, rateLimit: newRateLimit };

        if (wc.mode === "static" && !wc.domain) {
            // http-server mode: adjust UFW port if changed, then restart http-server
            if (newPort !== wc.port) {
                await executor.ufwClosePort(bot, wc.port);
                await executor.ufwOpenPort(bot, newPort);
            }
            await executor.startHttpServer(bot, newDistFolder, newPort);
        } else {
            // nginx mode: adjust UFW port if changed, then rewrite config
            if (newPort !== wc.port) {
                await executor.ufwClosePort(bot, wc.port);
                await executor.ufwOpenPort(bot, newPort);
            }
            await executor.nginxWriteConfig(bot, {
                mode: newMode,
                port: newPort,
                apiPort: newApiPort || null,
                distFolder: newDistFolder,
                domain: wc.domain || null,
                extraConfig: newExtraNginx,
                rateLimit: newRateLimit,
            });
            if (wc.domain && wc.sslEnabled) {
                await executor.nginxEnableSSL(bot, wc.domain, null);
                await executor.ufwOpenPort(bot, 443);
            }
        }

        const updated = await db.findOneAndUpdate("bots", { _id: req.params.id }, { websiteConfig: newWc });
        res.json({ message: "Website config updated", bot: updated });
    } catch (err) {
        next(err);
    }
});

/** POST /api/bots/:id/domain — set custom domain + issue SSL */
router.post("/:id/domain", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });
        if (bot.projectType !== "website") return res.status(400).json({ error: "Only website projects support custom domains" });

        const { domain, email } = req.body;
        if (!domain) return res.status(400).json({ error: "domain is required" });

        const wc = bot.websiteConfig;

        // If static site was running via http-server (no domain), stop it and close its port
        if (wc.mode === "static" && !wc.domain) {
            await executor.deleteBot(bot);
            await executor.ufwClosePort(bot, wc.port);
        }

        // Write nginx config with new domain (on the bot's node). The site's own
        // directives go with it: until 2026-12-05 they were left out here, so a
        // new domain served without them until the site's next start rewrote it.
        await executor.nginxWriteConfig(bot, {
            mode: wc.mode,
            port: wc.port,
            apiPort: wc.apiPort || null,
            distFolder: wc.distFolder,
            domain,
            extraConfig: wc.extraNginxConfig || null,
            rateLimit: wc.rateLimit !== false,
        });

        // certbot's HTTP challenge needs 80 open; 443 serves the cert afterwards.
        // (Worker nodes start with only SSH + the agent port open.)
        await executor.ufwOpenPort(bot, 80);

        // Issue SSL via certbot
        await executor.nginxEnableSSL(bot, domain, email || null);
        await executor.ufwOpenPort(bot, 443);

        // Persist domain + sslEnabled to DB
        const updated = await db.findOneAndUpdate(
            "bots",
            { _id: req.params.id },
            { websiteConfig: { ...wc, domain, sslEnabled: true } },
        );

        await createNotification(`Domain "${domain}" with SSL was configured for "${bot.name}".`, "info");
        res.json({ message: `SSL configured for ${domain}`, bot: updated });
    } catch (err) {
        next(err);
    }
});

/** POST /api/bots/:id/restart */
router.post("/:id/restart", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        if (bot.expiresAt && bot.expiresAt <= Date.now()) {
            return res.status(403).json({ error: "Bot is expired. Please extend to start." });
        }

        // Auto-stop if the bot has been restarted too many times in a short window.
        if (shouldAutoStop(req.params.id)) {
            restartTimestamps.delete(req.params.id); // reset counter after stopping
            await executor.stopBot(bot);
            await createNotification(
                `Bot "${bot.name}" was auto-stopped after ${RESTART_MAX} restarts within ${RESTART_WINDOW_MS / 1000}s.`,
                "restart",
            );
            return res.status(429).json({
                error: `Bot auto-stopped: restarted ${RESTART_MAX}+ times within ${RESTART_WINDOW_MS / 1000}s to prevent a restart loop.`,
            });
        }

        // Owner is reviving it: forget any crash-loop history the guard tracked
        // and clear its mark so a new restart-loop window starts here.
        await restartGuard.clear(bot._id);

        if (bot.projectType === "website" && bot.websiteConfig?.mode === "static") {
            const wc = bot.websiteConfig;
            await runBuildCommand(bot, wc.buildCommand);
            await applyWebsiteInfra(bot);
            await createNotification(`Website "${bot.name}" was restarted.`, "restart");
            return res.json({ message: "Website restarted" });
        }

        // Use startBot (which deletes + re-registers) so the wrapper script
        // is always regenerated with the current proxy settings.
        const proxyConf = await getProxyConf(bot);
        const output = await executor.startBot(bot, proxyConf);
        await createNotification(`Bot "${bot.name}" was restarted.`, "restart");
        res.json({ message: "Bot restarted", output });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
//  Git Update
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/bots/:id/update
 * Pull latest git changes, run install command, and restart the bot.
 * For local bots that are also git repos, git pull still works.
 * For local bots with no remote, only install + restart is performed.
 * Skips install entirely if bot has no installCommand.
 * A stopped project is updated but left stopped — the update never changes
 * whether it runs, so the next Start picks up the new code.
 */
router.post("/:id/update", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        if (bot.expiresAt && bot.expiresAt <= Date.now()) {
            return res.status(403).json({ error: "Bot is expired. Please extend to start." });
        }

        // Read before touching anything: the pull/install below does not change it.
        const keepStopped = executor.isStopped(await executor.getLiveStatus(bot));

        let pullOutput = "(skipped — no git remote)";
        let pullFailed = false;

        // Attempt git pull (on the bot's node)
        try {
            pullOutput = await executor.pullRepo(bot);
            console.log(`[Bots] git pull for "${bot.name}": ${pullOutput.trim().split('\n')[0]}`);
        } catch (err) {
            pullFailed = true;
            pullOutput = err.message || "unknown error";
            console.warn(`[Bots] git pull failed for "${bot.name}": ${pullOutput}`);
        }

        // Static website: skip install, run build if configured, then apply serving infra
        if (bot.projectType === "website" && bot.websiteConfig?.mode === "static") {
            const wc = bot.websiteConfig;
            await runBuildCommand(bot, wc.buildCommand);
            if (!keepStopped) await applyWebsiteInfra(bot);
            await createNotification(`Bot "${bot.name}" was updated / reinstalled.`, "reinstall");
            console.log(`[Bots] Updated static website "${bot.name}"${keepStopped ? " (left stopped)" : ""}`);
            return res.json({
                message: keepStopped ? "Website updated — left stopped" : "Website updated and restarted",
                pullOutput,
                pullFailed,
                restartOutput: keepStopped ? null : wc.domain ? "nginx config applied" : "http-server started",
            });
        }

        await executor.installDeps(bot, bot.installCommand);

        // Use startBot so wrapper script is refreshed with current proxy settings.
        // A stopped bot skips it; Start runs startBot anyway, so nothing is lost.
        let restartOutput = null;
        if (!keepStopped) {
            const proxyConf = await getProxyConf(bot);
            restartOutput = await executor.startBot(bot, proxyConf);
        }

        await createNotification(`Bot "${bot.name}" was updated / reinstalled.`, "reinstall");
        console.log(`[Bots] Updated bot "${bot.name}"${keepStopped ? " (left stopped)" : ""}`);
        res.json({
            message: keepStopped ? "Bot updated — left stopped" : "Bot updated and restarted",
            pullOutput,
            pullFailed,
            restartOutput,
        });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
//  .env Editor
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/bots/:id/env
 * Read the .env file of the bot. Returns empty string if no .env exists.
 */
router.get("/:id/env", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        try {
            const data = await executor.fsRead(bot, ".env");
            res.json({ content: data.content });
        } catch (err) {
            if (err.status === 404) return res.json({ content: "" });
            throw err;
        }
    } catch (err) {
        next(err);
    }
});

/**
 * PUT /api/bots/:id/env
 * Overwrite the .env file with new content.
 *
 * Body: { content: string }
 */
router.put("/:id/env", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        const { content } = req.body;
        if (content === undefined)
            return res.status(400).json({ error: "content is required" });

        await executor.fsWrite(bot, ".env", content);
        res.json({ message: ".env saved successfully" });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
//  File Manager
//
//  Every operation is relayed to the agent on the project's node, which runs
//  its own traversal check against its configured roots (agent/utils/paths.js).
//  The panel only guards what the agent cannot know: that the file manager must
//  never address the project directory itself.
// ─────────────────────────────────────────────────────────────────────────────

const multer = require("multer");

// Memory storage: the destination lives in another process (often another
// machine), so the file is buffered here and forwarded to the agent.
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024 },
});

/** True when a requested path is the project root rather than something inside it. */
const isProjectRoot = (reqPath) => {
    const p = String(reqPath || "").trim();
    return p === "" || p === "." || p === "/" || p === "./";
};

/**
 * GET /api/bots/:id/fs/download?path=...
 * Downloads a specific file.
 */
router.get("/:id/fs/download", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        let upstream;
        try {
            upstream = await executor.fsDownloadStream(bot, req.query.path);
        } catch (err) {
            const status = err.response?.status || 500;
            return res
                .status(status)
                .json({ error: status === 404 ? "File not found" : "Download failed on the node" });
        }

        if (upstream.headers["content-disposition"]) {
            res.setHeader("Content-Disposition", upstream.headers["content-disposition"]);
        }
        if (upstream.headers["content-type"]) {
            res.setHeader("Content-Type", upstream.headers["content-type"]);
        }
        upstream.data.pipe(res);
        upstream.data.on("error", () => res.end());
        req.on("close", () => upstream.data.destroy());
    } catch (err) {
        console.error(`[FS] Download error: ${err.message}`);
        next(err);
    }
});

/**
 * GET /api/bots/:id/fs/list?path=...
 * Lists directories and files for a given path relative to the project folder.
 */
router.get("/:id/fs/list", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        res.json(await executor.fsList(bot, req.query.path));
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/bots/:id/fs/read?path=...
 * Returns the contents of a specific file. Max 10MB (enforced by the agent).
 */
router.get("/:id/fs/read", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        res.json(await executor.fsRead(bot, req.query.path, req.query.binary === "true"));
    } catch (err) {
        next(err);
    }
});

/**
 * PUT /api/bots/:id/fs/write
 * Writes updated content to a specific file.
 * Body: { path: string, content: string, binary?: boolean }
 */
router.put("/:id/fs/write", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        const { path: reqPath, content, binary } = req.body;
        if (content === undefined || !reqPath) {
            return res.status(400).json({ error: "path and content are required" });
        }

        // Binary by explicit flag or by a known non-text extension — the client
        // sends base64 in both cases.
        const isBinaryFile =
            binary === true || /\.(db|sqlite|sqlite3|wasm|bin|exe|dll|so|dylib)$/i.test(reqPath);

        await executor.fsWrite(bot, reqPath, content, isBinaryFile);
        res.json({ message: "File saved successfully" });
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/bots/:id/fs/create
 * Creates a file or directory.
 * Body: { path: string, type: 'file' | 'dir' }
 */
router.post("/:id/fs/create", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        const { path: reqPath, type } = req.body;
        if (!reqPath || !type) {
            return res.status(400).json({ error: "path and type are required" });
        }

        await executor.fsCreate(bot, reqPath, type === "dir");
        res.json({ message: `${type === "dir" ? "Directory" : "File"} created successfully` });
    } catch (err) {
        next(err);
    }
});

/**
 * DELETE /api/bots/:id/fs/delete
 * Deletes a file or directory inside the project.
 * Body: { path: string }
 */
router.delete("/:id/fs/delete", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        const { path: reqPath } = req.body;
        if (!reqPath) return res.status(400).json({ error: "path is required" });
        // executor.fsDelete(bot, "") wipes the whole project — that belongs to
        // DELETE /api/bots/:id, never to the file manager.
        if (isProjectRoot(reqPath)) {
            return res.status(400).json({ error: "Cannot delete the root directory" });
        }

        await executor.fsDelete(bot, reqPath);
        res.json({ message: "Deleted successfully" });
    } catch (err) {
        next(err);
    }
});

/**
 * PUT /api/bots/:id/fs/rename
 * Renames a file or directory.
 * Body: { oldPath: string, newPath: string }
 */
router.put("/:id/fs/rename", async (req, res, next) => {
    try {
        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        const { oldPath, newPath } = req.body;
        if (!oldPath || !newPath) {
            return res.status(400).json({ error: "oldPath and newPath are required" });
        }
        if (isProjectRoot(oldPath) || isProjectRoot(newPath)) {
            return res.status(400).json({ error: "Cannot rename the root directory" });
        }

        await executor.fsRename(bot, oldPath, newPath);
        res.json({ message: "Renamed successfully" });
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/bots/:id/fs/upload
 * Uploads a file to the specified directory.
 * Form Data: path (string), file (File)
 */
router.post("/:id/fs/upload", upload.single("file"), async (req, res, next) => {
    try {
        if (!req.file) return res.status(400).json({ error: "No file uploaded" });

        const bot = await db.findOne("bots", { _id: req.params.id });
        if (!bot) return res.status(404).json({ error: "Bot not found" });

        await executor.fsUpload(bot, req.body.path || "", req.file.buffer, req.file.originalname);
        res.json({ message: "File uploaded successfully", file: req.file.originalname });
    } catch (err) {
        next(err);
    }
});

module.exports = router;

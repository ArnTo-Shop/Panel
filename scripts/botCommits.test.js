#!/usr/bin/env node
/**
 * Checks for the commit each project runs (2026-12-16): GET /api/bots/commits,
 * GET /api/bots/:id/commit (server/routes/bots.js) and executor.gitHeads, which
 * asks each node's agent once (POST /git/heads, agent 1.18.0+). Covered:
 *   - one /git/heads request per node, every project of that node in it, each
 *     addressed by executor.target (root+dir, or absPath for a local project)
 *   - startedAt = pm2 pm_uptime only for a process that is online; a stopped
 *     project and a static site (served from disk, even by http-server under
 *     pm2) send null — they run what the checkout holds
 *   - an agent older than 1.18.0 (bare 404) and a node that does not answer
 *     → an English { error } on each of its projects; the other nodes still answer
 *   - /commits is not taken for a project id by GET /:id; the remote-view
 *     context only asks the selected node
 * The real executor runs against a stubbed nodeService (fake agents per node);
 * db is in memory.
 * Run:  node scripts/botCommits.test.js
 */

const path = require("path");
const http = require("http");
const assert = require("assert");
const express = require("express");

// ── Stubs ────────────────────────────────────────────────────────────────────
const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, "..", "server", rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

const store = new Map();
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const match = (e, q) => Object.keys(q).every((k) => e[k] === q[k]);
stub("db", {
    find: async (m, q = {}) => clone((store.get(m) || []).filter((e) => match(e, q))),
    findOne: async (m, q) => clone((store.get(m) || []).find((e) => match(e, q))),
    findOneAndUpdate: async () => null,
    create: async () => null,
});

// Fake agents. n1 + n2 answer; "old" runs an agent before 1.18.0; "down" is offline.
const NODES = { n1: { _id: "n1", name: "node-1" }, n2: { _id: "n2", name: "node-2" }, old: { _id: "old", name: "old" }, down: { _id: "down", name: "down" } };
const pm2 = {
    // pm2Name → [status, pm_uptime]
    n1: { "b1-bot": ["online", 1_700_000_000_000], "b1-stopped": ["stopped", 1_600_000_000_000], "b2-static": ["online", 1_650_000_000_000] },
    n2: { "b3-full": ["online", 1_710_000_000_000], "b4-local": ["online", 1_720_000_000_000] },
    old: { "b5-old": ["online", 1] },
    down: {},
};
const headsCalls = [];
const agentRequest = async (node, method, url, opts = {}) => {
    if (node._id === "down") throw new Error(`[Node ${node.name}] ECONNREFUSED connect ECONNREFUSED`);
    const procs = pm2[node._id];
    if (method === "get" && url === "/pm2/list") {
        return { processes: Object.entries(procs).map(([name, [status, up]]) => ({ name, pm2_env: { status, pm_uptime: up, restart_time: 0 }, monit: {} })) };
    }
    if (method === "get" && url.startsWith("/pm2/status/")) {
        const p = procs[decodeURIComponent(url.slice("/pm2/status/".length))];
        return p ? { status: p[0], cpu: 0, memory: 0, restarts: 0, uptime: p[1] } : { status: "stopped", uptime: null };
    }
    if (method === "get" && url === "/nginx/list") return { configs: [] };
    if (method === "post" && url === "/git/heads") {
        if (node._id === "old") throw Object.assign(new Error(`[Node ${node.name}] Request failed with status code 404`), { agentStatus: 404 });
        headsCalls.push({ node: node._id, projects: opts.data.projects });
        const heads = {};
        for (const p of opts.data.projects) {
            if (p.id === "b4") continue; // the agent says nothing about it
            heads[p.id] = { sha: `${p.id}`.padEnd(40, "0"), short: p.id, subject: `HEAD of ${p.id}`, committedAt: 1, changedCount: 0, changed: [], running: null };
        }
        return { heads };
    }
    throw new Error(`unexpected agent call ${method} ${url}`);
};
stub("services/nodeService", {
    panelNodeId: () => "n1",
    resolveNodeId: (id) => (!id || id === "local" ? "n1" : id),
    getNode: async (id) => {
        const node = NODES[!id || id === "local" ? "n1" : id];
        if (!node) throw new Error(`Node "${id}" no longer exists`);
        return node;
    },
    getNodes: async () => Object.values(NODES),
    agentRequest,
});
const nothing = new Proxy({}, { get: () => async () => undefined });
stub("services/historyService", nothing);
stub("services/nodeReleases", nothing);
stub("services/staleCopies", nothing);
stub("services/schedulerService", { pickNode: async () => ({ nodeId: "n1", nodeName: "node-1", reason: "test" }) });
stub("routes/notifications", { createNotification: async () => {} });
stub("services/panelLog", { add: () => {} });

const router = require("../server/routes/bots");

const bots = [
    { _id: "b1", buyerID: "u1", botID: "bot", pm2Name: "b1-bot", nodeId: "local", projectType: "discord" },
    { _id: "b1s", buyerID: "u1", botID: "stopped", pm2Name: "b1-stopped", nodeId: "n1", projectType: "discord" },
    { _id: "b2", buyerID: "u2", botID: "static", pm2Name: "b2-static", nodeId: "n1", projectType: "website", websiteConfig: { mode: "static" } },
    { _id: "b3", buyerID: "u3", botID: "full", pm2Name: "b3-full", nodeId: "n2", projectType: "website", websiteConfig: { mode: "fullstack", domain: "x.test" } },
    { _id: "b4", buyerID: "u4", botID: "local", pm2Name: "b4-local", nodeId: "n2", source: "local", localPath: "/home/me/arnto/ArnTo-Auto", projectType: "discord" },
    { _id: "b5", buyerID: "u5", botID: "old", pm2Name: "b5-old", nodeId: "old", projectType: "discord" },
    { _id: "b6", buyerID: "u6", botID: "down", pm2Name: "b6-down", nodeId: "down", projectType: "discord" },
];
store.set("bots", bots);

// ── Harness ──────────────────────────────────────────────────────────────────
let failures = 0;
const test = async (name, fn) => {
    try {
        await fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures++;
        console.error(`  ✗ ${name}\n      ${err.stack || err.message}`);
    }
};

const app = express();
app.use(express.json());
// Stand-in for middleware/nodeContext: a header selects one node.
app.use((req, res, next) => {
    const id = req.headers["x-node"];
    req.nodeId = id || null;
    req.node = id ? NODES[id] : null;
    next();
});
app.use("/api/bots", router);
app.use((err, req, res, _next) => res.status(err.status || 500).json({ error: err.message }));

let base;
const get = (url, headers = {}) =>
    new Promise((resolve, reject) => {
        http.get(`${base}${url}`, { headers }, (res) => {
            let s = "";
            res.on("data", (d) => (s += d)).on("end", () => resolve({ status: res.statusCode, body: s ? JSON.parse(s) : null }));
        }).on("error", reject);
    });
const sent = (id) => headsCalls.flatMap((c) => c.projects).find((p) => p.id === id);

(async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${server.address().port}`;

    console.log("GET /api/bots/commits");
    const all = await get("/api/bots/commits");

    await test("answers every project, keyed by id (not taken for an id by GET /:id)", async () => {
        assert.strictEqual(all.status, 200, JSON.stringify(all.body));
        assert.deepStrictEqual(Object.keys(all.body).sort(), ["b1", "b1s", "b2", "b3", "b4", "b5", "b6"]);
        assert.strictEqual(all.body.b1.subject, "HEAD of b1");
    });

    await test("one /git/heads request per node that answers, with all of its projects", async () => {
        assert.deepStrictEqual(headsCalls.map((c) => c.node).sort(), ["n1", "n2"]);
        const n1 = headsCalls.find((c) => c.node === "n1").projects.map((p) => p.id).sort();
        assert.deepStrictEqual(n1, ["b1", "b1s", "b2"]);
    });

    await test("each project is addressed by executor.target", async () => {
        assert.deepStrictEqual({ ...sent("b1"), startedAt: undefined }, { id: "b1", root: "bots", dir: "u1/bot", startedAt: undefined });
        assert.strictEqual(sent("b3").root, "sites");
        assert.strictEqual(sent("b3").dir, "u3/full");
        assert.strictEqual(sent("b4").absPath, "/home/me/arnto/ArnTo-Auto");
        assert.strictEqual(sent("b4").dir, undefined);
    });

    await test("startedAt: pm_uptime of an online process; null when stopped or a static site", async () => {
        assert.strictEqual(sent("b1").startedAt, 1_700_000_000_000);
        assert.strictEqual(sent("b3").startedAt, 1_710_000_000_000);
        assert.strictEqual(sent("b1s").startedAt, null);
        assert.strictEqual(sent("b2").startedAt, null, "http-server serves the checkout from disk");
    });

    await test("old agent → update hint; offline node → did not answer; silent agent → its own error", async () => {
        assert.match(all.body.b5.error, /older than 1\.18\.0 — update the agent/);
        assert.match(all.body.b6.error, /did not answer/);
        assert.match(all.body.b4.error, /said nothing/);
        assert.strictEqual(all.body.b3.short, "b3", "the other node still answers");
    });

    await test("remote-view context: only the selected node is asked", async () => {
        headsCalls.length = 0;
        const r = await get("/api/bots/commits", { "x-node": "n2" });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(Object.keys(r.body).sort(), ["b3", "b4"]);
        assert.deepStrictEqual(headsCalls.map((c) => c.node), ["n2"]);
    });

    await test("?type= keeps to the page's own kind of project", async () => {
        const sites = await get("/api/bots/commits?type=website");
        assert.deepStrictEqual(Object.keys(sites.body).sort(), ["b2", "b3"]);
        const others = await get("/api/bots/commits?type=bots");
        assert.deepStrictEqual(Object.keys(others.body).sort(), ["b1", "b1s", "b4", "b5", "b6"]);
    });

    console.log("GET /api/bots/:id/commit");

    await test("one project: its entry, with startedAt from its own pm2 status", async () => {
        headsCalls.length = 0;
        const r = await get("/api/bots/b1/commit");
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.short, "b1");
        assert.strictEqual(headsCalls.length, 1);
        assert.deepStrictEqual(headsCalls[0].projects, [{ id: "b1", root: "bots", dir: "u1/bot", startedAt: 1_700_000_000_000 }]);
    });

    await test("a static site sends no startedAt; a stopped project neither", async () => {
        headsCalls.length = 0;
        await get("/api/bots/b2/commit");
        await get("/api/bots/b1s/commit");
        assert.deepStrictEqual(headsCalls.map((c) => c.projects[0].startedAt), [null, null]);
    });

    await test("old agent → the error entry; unknown project → 404", async () => {
        const r = await get("/api/bots/b5/commit");
        assert.strictEqual(r.status, 200);
        assert.match(r.body.error, /1\.18\.0/);
        assert.strictEqual((await get("/api/bots/nope/commit")).status, 404);
    });

    await test("nothing the routes answered is in Vietnamese", async () => {
        // Rule 29: every string the panel shows is English.
        for (const url of ["/api/bots/commits", "/api/bots/b5/commit", "/api/bots/b6/commit"]) {
            const r = await get(url);
            assert.ok(!/[À-ỹ]/.test(JSON.stringify(r.body)), `${url}: ${JSON.stringify(r.body)}`);
        }
    });

    server.close();
    if (failures) {
        console.error(`\n${failures} check(s) failed`);
        process.exit(1);
    }
    console.log("\nall checks passed");
})();

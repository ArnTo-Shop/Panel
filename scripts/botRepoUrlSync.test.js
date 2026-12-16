#!/usr/bin/env node
/**
 * Checks for POST /api/bots/:id/repo-url/sync (server/routes/bots.js): the
 * project's repoUrl follows the repo its checkout's origin names.
 *
 * The incident (2026-12-16): the owner's repos were transferred from a user
 * account into an org and every checkout was repointed with git remote set-url,
 * but the records (which Move / Rebuild from git clone) kept the old owner, and
 * the panel had no way to change repoUrl for a project that is not a
 * customer's. Covered:
 *   - only owner/name change: an https record stays https (the agent's clone
 *     needs that form), ".git" and an SSH host alias are kept
 *   - credentials in an https origin never reach the record
 *   - a record that already matches is not written, nor logged
 *   - node offline / not a repo, an origin or a record not on GitHub → 409,
 *     record untouched; unknown project → 404
 * The agent (executor), panel log and the rest of the route's services are
 * stubbed; db is in memory.
 * Run:  node scripts/botRepoUrlSync.test.js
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

// In-memory stand-in for server/db (same merge semantics as QuickDB.js).
const store = new Map();
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const match = (e, q) => Object.keys(q).every((k) => e[k] === q[k]);
let writes = 0;
stub("db", {
    create: async (m, d) => {
        const rec = { _id: `id${store.size + 1}`, ...clone(d) };
        store.set(m, [...(store.get(m) || []), rec]);
        return clone(rec);
    },
    find: async (m, q = {}) => clone((store.get(m) || []).filter((e) => match(e, q))),
    findOne: async (m, q) => clone((store.get(m) || []).find((e) => match(e, q))),
    findOneAndUpdate: async (m, q, d) => {
        writes++;
        const arr = store.get(m) || [];
        const i = arr.findIndex((e) => match(e, q));
        if (i === -1) return null;
        arr[i] = { ...arr[i], ...clone(d) };
        return clone(arr[i]);
    },
});

// What each project's checkout says its origin is (null = node offline / not a repo).
const origins = {};
const gitInfoCalls = [];
const executor = new Proxy({}, {
    get: (_, name) => async (...args) => {
        if (name === "gitInfo") {
            gitInfoCalls.push(args[0]._id);
            return { repoUrl: origins[args[0]._id] ?? null, branch: "main" };
        }
        return undefined;
    },
});
stub("services/executor", executor);
const nothing = new Proxy({}, { get: () => async () => undefined });
stub("services/historyService", nothing);
stub("services/nodeReleases", nothing);
stub("services/staleCopies", nothing);
stub("services/schedulerService", { pickNode: async () => ({ nodeId: "n1", nodeName: "node-1", reason: "test" }) });
stub("services/nodeService", { panelNodeId: () => "n1" });
stub("routes/notifications", { createNotification: async () => {} });
const logLines = [];
stub("services/panelLog", { add: (kind, text) => logLines.push({ kind, text }) });

const router = require("../server/routes/bots");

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
app.use("/api/bots", router);
app.use((err, req, res, _next) => res.status(err.status || 500).json({ error: err.message }));

let base;
const sync = (id) =>
    new Promise((resolve, reject) => {
        const req = http.request(`${base}/api/bots/${id}/repo-url/sync`, { method: "POST" }, (res) => {
            let s = "";
            res.on("data", (d) => (s += d)).on("end", () => resolve({ status: res.statusCode, body: s ? JSON.parse(s) : null }));
        });
        req.on("error", reject);
        req.end();
    });

const seed = (_id, repoUrl, origin) => {
    store.set("bots", [...(store.get("bots") || []), { _id, name: _id, repoUrl, branch: "main", source: "git" }]);
    origins[_id] = origin;
};
const record = (id) => store.get("bots").find((b) => b._id === id).repoUrl;

seed("auto", "https://github.com/khaiclone/arnto-auto", "git@github.com:ArnTo-Shop/ArnTo-Auto");
seed("shop", "https://github.com/KhaiClone/Arnto-Shop.git", "git@github.com:ArnTo-Shop/ArnTo-Shop.git");
seed("alias", "git@github.com-deploy1:old-owner/site.git", "git@github.com-deploy1:new-owner/site.git");
seed("creds", "https://github.com/old-owner/tool", `https://someone:${"not-a-real-secret"}@github.com/new-owner/tool.git`);
seed("same", "https://github.com/ArnTo-Shop/Panel.git", "https://github.com/ArnTo-Shop/Panel.git");
seed("offline", "https://github.com/old-owner/offline", null);
seed("gitlab", "https://github.com/old-owner/moved", "git@gitlab.com:someone/moved.git");
seed("nogit", null, "git@github.com:new-owner/whatever");

(async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${server.address().port}`;

    console.log("Follows the checkout");

    await test("an https record takes the origin's owner/name and stays https", async () => {
        const r = await sync("auto");
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.changed, true);
        assert.strictEqual(record("auto"), "https://github.com/ArnTo-Shop/ArnTo-Auto");
        assert.strictEqual(r.body.previous, "https://github.com/khaiclone/arnto-auto");
        assert.match(r.body.message, /Repo URL updated to https:\/\/github\.com\/ArnTo-Shop\/ArnTo-Auto/);
    });

    await test("\".git\" on the record is kept", async () => {
        const r = await sync("shop");
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(record("shop"), "https://github.com/ArnTo-Shop/ArnTo-Shop.git");
    });

    await test("an SSH host alias record keeps its alias", async () => {
        const r = await sync("alias");
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(record("alias"), "git@github.com-deploy1:new-owner/site.git");
    });

    await test("credentials in the origin never reach the record", async () => {
        const r = await sync("creds");
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(record("creds"), "https://github.com/new-owner/tool");
        assert.ok(!JSON.stringify(r.body).includes("not-a-real-secret"), "nothing of the credentials in the answer");
        assert.ok(!logLines.some((l) => l.text.includes("not-a-real-secret")), "nor in the panel log");
    });

    await test("each change is one panel log line naming the project, old and new URL", async () => {
        const line = logLines.find((l) => l.text.includes('"auto"'));
        assert.ok(line, JSON.stringify(logLines));
        assert.strictEqual(line.kind, "owner");
        assert.match(line.text, /https:\/\/github\.com\/ArnTo-Shop\/ArnTo-Auto/);
        assert.match(line.text, /was https:\/\/github\.com\/khaiclone\/arnto-auto/);
        assert.strictEqual(logLines.length, 4);
    });

    await test("a record that already matches is neither written nor logged", async () => {
        const before = { writes, lines: logLines.length };
        const r = await sync("same");
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.changed, false);
        assert.match(r.body.message, /already matches/);
        assert.deepStrictEqual({ writes, lines: logLines.length }, before);
    });

    console.log("Left alone");

    await test("node offline / not a repo → 409, record untouched", async () => {
        const r = await sync("offline");
        assert.strictEqual(r.status, 409);
        assert.match(r.body.error, /Could not read the checkout's origin/);
        assert.strictEqual(record("offline"), "https://github.com/old-owner/offline");
    });

    await test("an origin not on GitHub → 409, record untouched", async () => {
        const r = await sync("gitlab");
        assert.strictEqual(r.status, 409);
        assert.match(r.body.error, /not a GitHub repo/);
        assert.strictEqual(record("gitlab"), "https://github.com/old-owner/moved");
    });

    await test("a project with no GitHub repo URL → 409 before asking the node", async () => {
        const asked = gitInfoCalls.length;
        const r = await sync("nogit");
        assert.strictEqual(r.status, 409);
        assert.match(r.body.error, /not a GitHub URL/);
        assert.strictEqual(record("nogit"), null);
        assert.strictEqual(gitInfoCalls.length, asked, "the agent is not asked");
    });

    await test("an unknown project → 404", async () => {
        const r = await sync("nope");
        assert.strictEqual(r.status, 404);
    });

    await test("nothing the route answered is in Vietnamese", async () => {
        // Rule 29: every string the panel shows is English.
        for (const id of ["offline", "gitlab", "nogit", "same"]) {
            const r = await sync(id);
            assert.ok(!/[À-ỹ]/.test(JSON.stringify(r.body)), `${id}: ${JSON.stringify(r.body)}`);
        }
    });

    server.close();
    if (failures) {
        console.error(`\n${failures} check(s) failed`);
        process.exit(1);
    }
    console.log("\nall checks passed");
})();

#!/usr/bin/env node
/**
 * Checks for the proxy API (server/services/proxySource.js, routes/proxySource.js):
 * it needs its own key, hands out only enabled registered proxies with their login,
 * and leaves the pool untouched — no write to a proxy, no lease, no rotate call.
 * The database is in memory; the real proxyStore and proxyPool run on it.
 * Run:  node scripts/proxySource.test.js
 */

const path = require("path");
const http = require("http");
const assert = require("assert");
const express = require("express");

process.env.JWT_SECRET = "test-secret";

const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, "..", "server", rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

const data = {};
const proxyWrites = [];
const clone = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
stub("db", {
    get: async (k) => clone(data[k]),
    set: async (k, v) => void (data[k] = clone(v)),
    create: async (model, rec) => {
        const row = { _id: `p${(data[model] || []).length + 1}`, ...rec };
        data[model] = [...(data[model] || []), clone(row)];
        return row;
    },
    findOneAndUpdate: async (model, { _id }, patch) => {
        proxyWrites.push(patch);
        const row = data[model].find((r) => r._id === _id);
        return clone(Object.assign(row, clone(patch)));
    },
});
stub("services/nodeService", {
    getNodes: async () => [{ _id: "n1", name: "VPS", host: "203.0.113.9", port: 4200, apiKey: "k" }],
    isNodeOffline: () => false,
});

const proxyStore = require("../server/services/proxyStore");
const proxyPool = require("../server/services/proxyPool");

let failures = 0;
const test = async (name, fn) => {
    try {
        await fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures++;
        console.log(`  ✗ ${name}\n    ${err.stack}`);
    }
};

(async () => {
    console.log("proxy API");

    // The provider's IP-change link: counts how often it is called.
    let rotations = 0;
    const provider = http.createServer((req, res) => { rotations++; res.end("ok"); });
    await new Promise((r) => provider.listen(0, "127.0.0.1", r));

    const app = express();
    app.use(express.json());
    app.use("/api/public/proxy", require("../server/routes/proxySource"));
    app.use("/api/proxies", require("../server/routes/proxies"));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const ask = (query = "", headers = {}) => fetch(`${base}/api/public/proxy${query}`, { headers });

    const rot = await proxyStore.create({
        label: "rot", host: "198.51.100.1", port: 8000, username: "u", password: "p@ss", type: "rotating",
        rotateUrl: `http://127.0.0.1:${provider.address().port}/`, rotateMinIntervalSec: 0,
    });
    const open = await proxyStore.create({ label: "open", host: "198.51.100.2", port: 8001 });
    const off = await proxyStore.create({ label: "off", host: "198.51.100.3", port: 8002, enabled: false });

    await test("off until a key is made", async () => {
        assert.strictEqual((await ask()).status, 401);
        assert.strictEqual((await ask("?key=")).status, 401);
        assert.strictEqual((await (await fetch(`${base}/api/proxies/source`)).json()).enabled, false);
    });

    const { key } = await (await fetch(`${base}/api/proxies/source/key`, { method: "POST" })).json();

    await test("a wrong or repeated key is refused; the page can read the key again", async () => {
        assert.strictEqual((await ask("?key=px_nope")).status, 401);
        assert.strictEqual((await ask(`?key=${key}&key=${key}`)).status, 401);
        assert.strictEqual((await (await fetch(`${base}/api/proxies/source`)).json()).key, key);
        assert.ok(!JSON.stringify(data.proxy_source).includes(key), "stored in clear");
    });

    await test("ip:port:user:pass as JSON and as text, key in query or header", async () => {
        const res = await ask(`?key=${key}&id=${rot._id}`);
        assert.strictEqual(res.headers.get("cache-control"), "no-store");
        const j = await res.json();
        assert.strictEqual(j.proxy, "198.51.100.1:8000:u:p@ss");
        assert.deepStrictEqual([j.ok, j.protocol, j.ip, j.port, j.user, j.pass], [true, "http", "198.51.100.1", 8000, "u", "p@ss"]);
        assert.ok(!("rotateUrl" in j));
        const txt = await ask(`?format=txt&id=${rot._id}`, { "x-api-key": key });
        assert.strictEqual(await txt.text(), "198.51.100.1:8000:u:p@ss");
    });

    await test("no login → ip:port only", async () => {
        assert.strictEqual(await (await ask(`?key=${key}&id=${open._id}&format=txt`)).text(), "198.51.100.2:8001");
    });

    await test("random pick: every enabled proxy, never a disabled one or a VPS", async () => {
        const seen = new Set();
        for (let i = 0; i < 80; i++) seen.add((await (await ask(`?key=${key}`)).json()).ip);
        assert.deepStrictEqual([...seen].sort(), ["198.51.100.1", "198.51.100.2"]);
        assert.strictEqual((await ask(`?key=${key}&id=${off._id}`)).status, 404);
        assert.strictEqual((await ask(`?key=${key}&id=n1`)).status, 404);
    });

    await test("handing out changes nothing on the pool; the panel still rotates as usual", async () => {
        assert.deepStrictEqual(proxyWrites, []);
        assert.strictEqual(proxyPool.isBusy(rot._id), false);
        assert.strictEqual(rotations, 0);
        assert.strictEqual((await proxyStore.rotate(rot._id, { reason: "idle" })).ok, true);
        assert.strictEqual(rotations, 1);
    });

    await test("handed out even while a panel run holds it", async () => {
        const lease = await proxyPool.acquire("acc", { route: rot._id });
        assert.strictEqual(proxyPool.isBusy(rot._id), true);
        assert.strictEqual((await ask(`?key=${key}&id=${rot._id}`)).status, 200);
        lease.release();
    });

    await test("a new key kills the old one; turning off kills every key", async () => {
        const next = await (await fetch(`${base}/api/proxies/source/key`, { method: "POST" })).json();
        assert.strictEqual((await ask(`?key=${key}`)).status, 401);
        assert.strictEqual((await ask(`?key=${next.key}`)).status, 200);
        await fetch(`${base}/api/proxies/source/key`, { method: "DELETE" });
        assert.strictEqual((await ask(`?key=${next.key}`)).status, 401);
    });

    await test("no enabled proxy → 404", async () => {
        const { key: k } = await (await fetch(`${base}/api/proxies/source/key`, { method: "POST" })).json();
        data.proxies = data.proxies.filter((p) => p._id === off._id);
        assert.strictEqual((await ask(`?key=${k}`)).status, 404);
    });

    console.log(failures ? `\n${failures} failed` : "\nAll passed");
    process.exit(failures ? 1 : 0);
})();

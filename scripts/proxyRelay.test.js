#!/usr/bin/env node
/**
 * Checks for the proxy relay (server/services/proxyRelay.js): the port opens only
 * while a relayed proxy exists, the login the proxy API gives works and nothing else
 * does, traffic always leaves through the registered proxy (HTTP and SOCKS5) and never
 * directly, and switching off / replacing the key cuts live connections.
 * Everything is local: an echo target, a fake HTTP proxy and a fake SOCKS5 proxy.
 * Run:  node scripts/proxyRelay.test.js
 */

const path = require("path");
const http = require("http");
const net = require("net");
const assert = require("assert");
const express = require("express");

const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, "..", "server", rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
const data = {};
const clone = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
stub("db", {
    get: async (k) => clone(data[k]),
    set: async (k, v) => void (data[k] = clone(v)),
    create: async (model, rec) => {
        const row = { _id: `p${(data[model] || []).length + 1}`, ...rec };
        data[model] = [...(data[model] || []), clone(row)];
        return row;
    },
    findOneAndUpdate: async (model, { _id }, patch) => clone(Object.assign(data[model].find((r) => r._id === _id), clone(patch))),
    findOneAndDelete: async (model, { _id }) => {
        const row = data[model].find((r) => r._id === _id);
        data[model] = data[model].filter((r) => r !== row);
        return row;
    },
});
stub("services/nodeService", {
    getNodes: async () => [],
    isNodeOffline: () => false,
    panelNodeId: () => "n1",
    getNode: async () => ({ _id: "n1", host: "127.0.0.1" }),
});

const listen = (server, port = 0) => new Promise((r) => server.listen(port, "127.0.0.1", () => r(server.address().port)));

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
    console.log("proxy relay");
    process.env.JWT_SECRET = "test-secret";

    // A free port for the relay, taken and given back.
    const probe = net.createServer();
    const relayPort = await listen(probe);
    await new Promise((r) => probe.close(r));
    process.env.PROXY_RELAY_PORT = String(relayPort);

    const target = net.createServer((s) => { s.on("error", () => {}); s.on("data", (d) => s.write(`echo:${d}`)); });
    const targetPort = await listen(target);

    // The provider's HTTP proxy: login up:secret.
    const via = [];
    const wantAuth = `Basic ${Buffer.from("up:secret").toString("base64")}`;
    const upstream = http.createServer((req, res) => {
        via.push(`plain ${req.url} ${req.headers["proxy-authorization"] === wantAuth} ${req.method}`);
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => { res.setHeader("x-from", "upstream"); res.end(`got:${body}`); });
    });
    upstream.on("connect", (req, sock) => {
        sock.on("error", () => {});
        via.push(`connect ${req.url} ${req.headers["proxy-authorization"] === wantAuth}`);
        if (req.url.startsWith("blocked.test")) return sock.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        const out = net.connect(targetPort, "127.0.0.1", () => { sock.write("HTTP/1.1 200 OK\r\n\r\n"); out.pipe(sock); sock.pipe(out); });
        out.on("error", () => sock.destroy());
        sock.on("close", () => out.destroy());
    });
    const upstreamPort = await listen(upstream);

    // A SOCKS5 proxy with no login; records the name it was asked for.
    const socks = net.createServer((s) => {
        s.on("error", () => {});
        s.once("data", () => {
            s.write(Buffer.from([5, 0]));
            s.once("data", (b) => {
                via.push(`socks type${b[3]} ${b.subarray(5, 5 + b[4])}`);
                const out = net.connect(targetPort, "127.0.0.1", () => {
                    s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
                    out.pipe(s); s.pipe(out);
                });
                out.on("error", () => s.destroy());
                s.on("close", () => out.destroy());
            });
        });
    });
    const socksPort = await listen(socks);

    const proxyRelay = require("../server/services/proxyRelay");
    const app = express();
    app.use(express.json());
    app.use("/api/public/proxy", require("../server/routes/proxySource"));
    app.use("/api/proxies", require("../server/routes/proxies"));
    const base = `http://127.0.0.1:${await listen(http.createServer(app))}`;
    const call = async (method, url, body) =>
        (await fetch(`${base}${url}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })).json();

    /** CONNECT through the relay → { status, socket }. */
    const connect = (login, to = "example.test:443") =>
        new Promise((resolve, reject) => {
            const req = http.request({
                host: "127.0.0.1", port: relayPort, method: "CONNECT", path: to, agent: false,
                headers: login ? { "Proxy-Authorization": `Basic ${Buffer.from(login).toString("base64")}` } : {},
            });
            req.on("connect", (res, socket) => { socket.on("error", () => {}); resolve({ status: res.statusCode, socket }); });
            req.on("error", reject);
            req.end();
        });
    const say = (socket, text) => new Promise((r) => { socket.once("data", (d) => r(String(d))); socket.write(text); });
    const closed = (socket) => new Promise((r, no) => {
        if (socket.destroyed) return r();
        socket.resume();
        socket.once("close", r);
        setTimeout(() => no(new Error("still open")), 3000).unref();
    });

    await proxyRelay.start();
    const a = await call("POST", "/api/proxies", { label: "a", host: "127.0.0.1", port: upstreamPort, username: "up", password: "secret", relay: true });
    const b = await call("POST", "/api/proxies", { label: "b", host: "127.0.0.1", port: upstreamPort });

    await test("API off → the port stays closed", async () => {
        assert.strictEqual(proxyRelay.status().listening, false);
        await assert.rejects(connect("x:y"));
    });

    let source = await call("POST", "/api/proxies/source/key");
    const give = (id) => call("GET", `/api/public/proxy?key=${source.key}&id=${id}`);
    const loginOf = (j) => `${j.user}:${j.pass}`;
    let first;

    await test("API on → the relay's address and login, not the proxy's", async () => {
        assert.strictEqual(source.relay.listening, true);
        first = await give(a._id);
        assert.deepStrictEqual([first.ip, first.port, first.protocol, first.relay], ["127.0.0.1", relayPort, "http", true]);
        assert.strictEqual(first.proxy, `127.0.0.1:${relayPort}:${first.user}:${first.pass}`);
        assert.ok(!JSON.stringify(first).includes("secret"));
        assert.strictEqual((await give(b._id)).port, upstreamPort, "a proxy without relay keeps its own address");
    });

    await test("tunnels through the registered proxy, with that proxy's login", async () => {
        via.length = 0;
        const { status, socket } = await connect(loginOf(first));
        assert.strictEqual(status, 200);
        assert.strictEqual(await say(socket, "hi"), "echo:hi");
        assert.deepStrictEqual(via, ["connect example.test:443 true"]);
        socket.destroy();
    });

    await test("no login, a wrong one, or another proxy's id → 407, nothing goes out", async () => {
        via.length = 0;
        for (const login of [null, `${first.user}:nope`, `${b._id}:${first.pass}`, `nobody:${first.pass}`, first.user])
            assert.strictEqual((await connect(login)).status, 407, String(login));
        assert.deepStrictEqual(via, []);
    });

    await test("plain http:// is forwarded, the relay's login is not", async () => {
        via.length = 0;
        const out = await new Promise((resolve, reject) => {
            const req = http.request({
                host: "127.0.0.1", port: relayPort, method: "POST", path: "http://example.test/x", agent: false,
                headers: { Host: "example.test", "Proxy-Authorization": `Basic ${Buffer.from(loginOf(first)).toString("base64")}` },
            }, (res) => { let t = ""; res.on("data", (d) => (t += d)); res.on("end", () => resolve([res.statusCode, res.headers["x-from"], t])); });
            req.on("error", reject);
            req.end("body");
        });
        assert.deepStrictEqual(out, [200, "upstream", "got:body"]);
        assert.deepStrictEqual(via, ["plain http://example.test/x true POST"]);
    });

    await test("a refusing or dead proxy → 502, never a direct connection", async () => {
        assert.strictEqual((await connect(loginOf(first), "blocked.test:443")).status, 502);
        const dead = await call("POST", "/api/proxies", { label: "dead", host: "127.0.0.1", port: 1, relay: true });
        assert.strictEqual((await connect(loginOf(await give(dead._id)), `127.0.0.1:${targetPort}`)).status, 502);
        await call("DELETE", `/api/proxies/${dead._id}`);
    });

    await test("a malformed target → 400", async () => {
        assert.strictEqual((await connect(loginOf(first), "example.test:99999")).status, 400);
    });

    await test("SOCKS5 proxy: the proxy resolves the name", async () => {
        const s = await call("POST", "/api/proxies", { label: "s", protocol: "socks5", host: "127.0.0.1", port: socksPort, relay: true });
        via.length = 0;
        const { status, socket } = await connect(loginOf(await give(s._id)));
        assert.strictEqual(status, 200);
        assert.strictEqual(await say(socket, "yo"), "echo:yo");
        assert.deepStrictEqual(via, ["socks type3 example.test"]);
        await call("DELETE", `/api/proxies/${s._id}`);
        await closed(socket);
    });

    await test("replacing the key cuts connections and kills the old login", async () => {
        const { socket } = await connect(loginOf(first));
        source = await call("POST", "/api/proxies/source/key");
        await closed(socket);
        assert.strictEqual((await connect(loginOf(first))).status, 407);
        first = await give(a._id);
        assert.strictEqual((await connect(loginOf(first))).status, 200);
    });

    await test("relay switched off → connection cut, port closed, own address again", async () => {
        const { socket } = await connect(loginOf(first));
        await call("PATCH", `/api/proxies/${a._id}`, { relay: false });
        await closed(socket);
        assert.strictEqual(proxyRelay.status().listening, false);
        await assert.rejects(connect(loginOf(first)));
        assert.strictEqual((await give(a._id)).port, upstreamPort);
    });

    await test("an unrelated edit keeps the relay on; a taken port is reported, the API says 503", async () => {
        const squatter = net.createServer();
        await new Promise((r) => squatter.listen(relayPort, "0.0.0.0", r));
        await call("PATCH", `/api/proxies/${a._id}`, { relay: true });
        assert.match(proxyRelay.status().error, /already in use/);
        assert.strictEqual((await give(a._id)).ok, false);
        await new Promise((r) => squatter.close(r));
        assert.strictEqual((await call("PATCH", `/api/proxies/${a._id}`, { note: "x" })).relay, true);
        assert.strictEqual(proxyRelay.status().listening, true);
    });

    await test("a replaced (fenced) panel stops relaying", async () => {
        stub("services/discordBus", { stop: async () => {} });
        stub("services/questService", { suspendAll: async () => 0 });
        require("../server/services/lifecycle").fence({});
        assert.strictEqual(proxyRelay.status().listening, false);
        await proxyRelay.sync();
        assert.strictEqual(proxyRelay.status().listening, false);
    });

    console.log(failures ? `\n${failures} failed` : "\nAll passed");
    process.exit(failures ? 1 : 0);
})();

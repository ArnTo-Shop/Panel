const crypto = require("crypto");
const http = require("http");
const https = require("https");
const { SocksProxyAgent } = require("socks-proxy-agent");
const db = require("../db");
const lifecycle = require("./lifecycle");
const nodeService = require("./nodeService");
const proxyStore = require("./proxyStore");

// ─────────────────────────────────────────────────────────────────────────────
//  Proxy relay — a small HTTP proxy on the panel's machine whose only way out is
//  one of the owner's registered proxies.
//
//  Why: providers such as proxy.vn accept connections from whitelisted IPs only,
//  and the panel's machine is the one on that list. A project elsewhere that got
//  the proxy's own address from the proxy API is cut off (ECONNRESET), so for a
//  proxy with `relay` on the API answers with THIS address instead, and the
//  provider still sees the panel (the user's choice, 2026-12-26).
//
//    project → panel machine:PROXY_RELAY_PORT → registered proxy → target
//
//  - The login picks the proxy: user = its id, pass = password() below, tied to
//    the proxy API key — replacing or turning off that key kills both.
//  - It never goes out directly. A dead proxy is a 502, never the VPS's own IP,
//    and a target such as 127.0.0.1 is the proxy's, not this machine's.
//  - Like the API, it takes no lease: the panel rotates the proxy as if the relay
//    were not there.
//  - The port is open only while there is something to relay. The machine's
//    firewall is not touched from here: the owner opens the port.
// ─────────────────────────────────────────────────────────────────────────────

const SOURCE_KEY = "proxy_source"; // written by proxySource.js
const DEFAULT_PORT = 4280;
const DIAL_TIMEOUT_MS = 20_000;
// Longer than any keep-alive in use (Discord's gateway beats every ~41s).
const IDLE_MS = 10 * 60 * 1000;
const MAX_CONNECTIONS = 1000;

const port = () => parseInt(process.env.PROXY_RELAY_PORT, 10) || DEFAULT_PORT;

let started = false;
let server = null;
let lastError = null;
const open = new Map(); // client socket → id of the proxy it goes through

// ── Who may use it ───────────────────────────────────────────────────────────

/** The relay password of a proxy, or null while the proxy API is off. */
async function password(id) {
    const source = await db.get(SOURCE_KEY);
    if (!source?.hash || !process.env.JWT_SECRET) return null;
    return crypto.createHmac("sha256", process.env.JWT_SECRET).update(`relay:${source.hash}:${id}`).digest("base64url");
}

const relayed = (rec) => !!rec && rec.enabled !== false && rec.relay === true;

/** The proxy record this request may use, or null. */
async function authorize(req) {
    const m = /^Basic\s+(.+)$/i.exec(req.headers["proxy-authorization"] || "");
    if (!m) return null;
    const login = Buffer.from(m[1], "base64").toString("utf8");
    const at = login.indexOf(":");
    if (at < 1) return null;
    const rec = await proxyStore.get(login.slice(0, at));
    const want = relayed(rec) ? await password(rec._id) : null;
    if (!want) return null;
    const digest = (s) => crypto.createHash("sha256").update(s).digest();
    return crypto.timingSafeEqual(digest(login.slice(at + 1)), digest(want)) ? rec : null;
}

// ── Going out through the registered proxy ───────────────────────────────────

const isSocks = (rec) => rec.protocol.startsWith("socks");

// socks5h / socks4a: the proxy resolves the name, not this machine. No `timeout`
// option: the agent would also cut an open tunnel after that long without traffic
// (dialling has a 30s limit of its own in the socks package).
const socksAgent = (rec) =>
    new SocksProxyAgent(proxyStore.proxyUrl(rec).replace(/^socks5:/, "socks5h:").replace(/^socks4:/, "socks4a:"));

function upstreamAuth(rec) {
    const { username, password: pass } = proxyStore.credentials(rec);
    return username ? { "Proxy-Authorization": `Basic ${Buffer.from(`${username}:${pass}`).toString("base64")}` } : {};
}

/** A request TO an http(s) proxy: CONNECT host:port, or a plain request by its full URL. */
const askUpstream = (rec, options) =>
    (rec.protocol === "https" ? https : http).request({ host: rec.host, port: rec.port, agent: false, ...options });

/** A raw connection to host:port through the proxy → { socket, head }. */
async function dial(rec, host, targetPort) {
    if (isSocks(rec)) {
        // The agent reports on the request it serves; a bare tunnel has none.
        const noRequest = { emit() {}, destroy() {} };
        const socket = await socksAgent(rec).connect(noRequest, { host, port: targetPort, secureEndpoint: false });
        return { socket, head: null };
    }
    return new Promise((resolve, reject) => {
        const target = `${host.includes(":") ? `[${host}]` : host}:${targetPort}`;
        const req = askUpstream(rec, { method: "CONNECT", path: target, headers: { Host: target, ...upstreamAuth(rec) } });
        const timer = setTimeout(() => req.destroy(new Error("timeout")), DIAL_TIMEOUT_MS);
        req.once("connect", (res, socket, head) => {
            clearTimeout(timer);
            if (res.statusCode === 200) return resolve({ socket, head });
            socket.destroy();
            reject(new Error(`HTTP ${res.statusCode}`));
        });
        // Not a proxy: it answered CONNECT like an ordinary request.
        req.once("response", (res) => {
            clearTimeout(timer);
            res.destroy();
            reject(new Error(`HTTP ${res.statusCode}`));
        });
        req.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
        req.end();
    });
}

// ── The proxy server ─────────────────────────────────────────────────────────

const REFUSED = {
    400: "Bad Request",
    407: "Proxy Authentication Required",
    502: "Bad Gateway",
};
const refuse = (socket, status) =>
    socket.end(
        `HTTP/1.1 ${status} ${REFUSED[status]}\r\n` +
            (status === 407 ? 'Proxy-Authenticate: Basic realm="relay"\r\n' : "") +
            "Content-Length: 0\r\nConnection: close\r\n\r\n",
    );

function track(socket, rec) {
    if (!open.has(socket)) socket.once("close", () => open.delete(socket));
    open.set(socket, rec._id);
}

/** HTTPS and anything else that tunnels. */
async function onConnect(req, client, head) {
    client.on("error", () => client.destroy());
    try {
        const rec = await authorize(req);
        if (!rec) return refuse(client, 407);
        const m = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9._-]+)):(\d{1,5})$/i.exec(req.url || "");
        if (!m || +m[3] < 1 || +m[3] > 65535) return refuse(client, 400);
        track(client, rec);

        const up = await dial(rec, m[1] || m[2], +m[3]);
        const kill = () => {
            up.socket.destroy();
            client.destroy();
        };
        up.socket.on("error", kill);
        // The client left, or its proxy was switched off, while we were dialling.
        if (client.destroyed) return kill();
        client.on("close", kill);
        up.socket.on("close", kill);
        client.setTimeout(IDLE_MS, kill);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (up.head?.length) client.write(up.head);
        if (head?.length) up.socket.write(head);
        up.socket.pipe(client);
        client.pipe(up.socket);
    } catch {
        // Not logged: a dead proxy would fill the panel log with one line per request.
        if (!client.destroyed) refuse(client, 502);
    }
}

/** Plain http:// — the client sends the full URL. */
async function onRequest(req, res) {
    const answer = (status) => {
        if (res.headersSent) return res.destroy();
        if (status === 407) res.setHeader("Proxy-Authenticate", 'Basic realm="relay"');
        res.writeHead(status, { Connection: "close" }).end();
    };
    try {
        const rec = await authorize(req);
        if (!rec) return answer(407);
        if (!/^http:\/\//i.test(req.url) || !URL.canParse(req.url)) return answer(400);
        track(req.socket, rec);

        const headers = { ...req.headers };
        delete headers["proxy-authorization"]; // the relay's login stays here
        delete headers["proxy-connection"];
        const up = isSocks(rec)
            ? http.request(req.url, { method: req.method, headers, agent: socksAgent(rec) })
            : askUpstream(rec, { method: req.method, path: req.url, headers: { ...headers, ...upstreamAuth(rec) } });
        up.setTimeout(IDLE_MS, () => up.destroy(new Error("timeout")));
        up.on("response", (r) => {
            // The proxy refusing the PANEL's login is not the caller's to answer.
            if (r.statusCode === 407) {
                r.resume();
                return answer(502);
            }
            res.writeHead(r.statusCode, r.headers);
            r.on("error", () => res.destroy());
            r.pipe(res);
        });
        up.on("error", () => answer(502));
        res.on("close", () => up.destroy());
        req.pipe(up);
    } catch {
        answer(502);
    }
}

// ── Opening and closing the port ─────────────────────────────────────────────

const close = () => {
    for (const socket of open.keys()) socket.destroy();
    server?.close();
    server?.closeAllConnections();
    server = null;
};

function listen() {
    return new Promise((resolve) => {
        const s = http.createServer(onRequest);
        s.maxConnections = MAX_CONNECTIONS;
        s.on("connect", onConnect);
        s.once("error", (err) => {
            lastError = err.code === "EADDRINUSE" ? `Port ${port()} is already in use.` : err.message;
            console.error(`[ProxyRelay] could not listen on ${port()}: ${err.message}`);
            resolve();
        });
        s.listen(port(), "0.0.0.0", () => {
            server = s;
            lastError = null;
            console.log(`[ProxyRelay] listening on ${port()}`);
            resolve();
        });
    });
}

let queue = Promise.resolve();
/**
 * Bring the port in line with the settings — after every change to a proxy or to
 * the API key. Connections through a proxy that is no longer relayed are cut;
 * `dropAll` cuts every one (their password just changed). Never rejects.
 */
function sync({ dropAll = false } = {}) {
    queue = queue
        .then(async () => {
            if (!started) return;
            const on = !!(await db.get(SOURCE_KEY))?.hash && lifecycle.get().state !== "fenced";
            const ids = new Set(on ? (await proxyStore.all()).filter(relayed).map((p) => p._id) : []);
            for (const [socket, id] of open) if (dropAll || !ids.has(id)) socket.destroy();
            if (!ids.size) {
                lastError = null;
                close();
            } else if (!server) {
                await listen();
            }
        })
        .catch((err) => console.error(`[ProxyRelay] ${err.message}`));
    return queue;
}

function start() {
    started = true;
    return sync();
}

// The replaced panel's IP is no longer the one projects are told about.
lifecycle.onFence(close);

// ── For the proxy API and the page ───────────────────────────────────────────

const status = () => ({ port: port(), listening: !!server, error: lastError });

/** What a project uses instead of the proxy's own address. */
async function endpoint(rec) {
    const node = await nodeService.getNode(nodeService.panelNodeId());
    // node.host is the machine's PUBLIC address (see nodeService).
    if (!server || !node?.host) throw Object.assign(new Error("The proxy relay is not running."), { status: 503 });
    return { host: node.host, port: port(), username: rec._id, password: await password(rec._id) };
}

module.exports = { start, sync, status, endpoint, relayed };

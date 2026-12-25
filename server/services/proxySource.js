const crypto = require("crypto");
const db = require("../db");
const agentCrypto = require("./agentCrypto");
const proxyStore = require("./proxyStore");
const proxyRelay = require("./proxyRelay");

// ─────────────────────────────────────────────────────────────────────────────
//  Proxy source API — the panel as a proxy provider: a project anywhere calls
//  GET /api/public/proxy?key=… and gets one of the owner's proxies back as
//  ip:port:user:pass, the way a provider's own "get proxy" link works.
//
//  Only proxies registered on /proxies are ever handed out. The panel's VPSes are
//  not in proxyStore, so they cannot leak from here — never go through proxyPool,
//  which mixes them in.
//
//  Handing one out is READ-ONLY for the pool (the user's rule, 2026-12-25): no
//  lease, no rotation, no "last used" stamp. The panel does not know what the
//  caller does with the proxy, and keeps rotating it while idle, or not, exactly
//  as if nobody had asked.
//
//  A proxy with `relay` on is handed out as the panel's relay address and login
//  instead of its own (services/proxyRelay.js): for providers that only accept
//  the panel's IP.
//
//  It has a key of its own rather than the project keys of /api/external: every
//  customer's bot holds one of those, and would get the owner's paid proxies.
//  Stored encrypted (not only hashed) so the page can show the link again.
// ─────────────────────────────────────────────────────────────────────────────

const KEY = "proxy_source";

const _err = (message, status = 400) => Object.assign(new Error(message), { status });

const secret = () => {
    if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET is not set — the proxy API key cannot be stored");
    return process.env.JWT_SECRET;
};
const digest = (s) => crypto.createHash("sha256").update(String(s)).digest();

/** For the owner's page: the key in clear, or null while the API is off. */
async function describe() {
    const rec = await db.get(KEY);
    if (!rec?.hash) return { enabled: false, key: null, createdAt: null, relay: proxyRelay.status() };
    let key = null;
    try {
        key = agentCrypto.decrypt(rec.enc, secret());
    } catch {
        // JWT_SECRET changed: the link still works, it just cannot be shown again.
    }
    return { enabled: true, key, createdAt: rec.createdAt, relay: proxyRelay.status() };
}

/** Turn the API on, or replace its key — the previous key stops working at once. */
async function newKey() {
    const key = `px_${crypto.randomBytes(24).toString("base64url")}`;
    await db.set(KEY, {
        hash: digest(key).toString("hex"),
        enc: agentCrypto.encrypt(key, secret()),
        createdAt: Date.now(),
    });
    // The relay's passwords come from the key: whoever is connected had an old one.
    await proxyRelay.sync({ dropAll: true });
    return describe();
}

async function turnOff() {
    await db.set(KEY, {});
    await proxyRelay.sync({ dropAll: true });
    return describe();
}

async function verify(key) {
    if (typeof key !== "string" || !key) return false;
    const rec = await db.get(KEY);
    if (!rec?.hash) return false;
    return crypto.timingSafeEqual(digest(key), Buffer.from(rec.hash, "hex"));
}

/** One enabled proxy: the one asked for by `id`, otherwise any of them. */
async function pick({ id } = {}) {
    const enabled = (await proxyStore.all()).filter((p) => p.enabled !== false);
    const rec = id ? enabled.find((p) => p._id === id) : enabled[Math.floor(Math.random() * enabled.length)];
    if (!rec) throw _err(id ? "This proxy does not exist or is disabled." : "No proxy available.", 404);

    const relay = proxyRelay.relayed(rec);
    const { host, port, username, password } = relay
        ? await proxyRelay.endpoint(rec)
        : { host: rec.host, port: rec.port, ...proxyStore.credentials(rec) };
    return {
        // ip:port alone for a proxy with no login (IP whitelist).
        proxy: [host, port, ...(username ? [username, password] : [])].join(":"),
        // The relay speaks HTTP whatever the proxy behind it speaks.
        protocol: relay ? "http" : rec.protocol,
        ip: host,
        port,
        user: username,
        pass: password,
        id: rec._id,
        label: rec.label,
        type: rec.type,
        relay,
    };
}

module.exports = { describe, newKey, turnOff, verify, pick };

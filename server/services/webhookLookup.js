// ─────────────────────────────────────────────────────────────────────────────
//  Tools → Webhook lookup: what a Discord webhook URL is, and whether it still
//  works.
//
//  The URL itself is the key: anyone holding it can post as the webhook, edit or
//  delete its messages, and delete the webhook. So it is treated like the bot
//  token of Tools → Bot token check — it arrives in a POST body, is used for one
//  read and dropped: never saved, never logged, never sent back (only the ID).
//
//  Two reads, side by side:
//    GET /webhooks/:id/:token   no login — the URL's own answer: works (with the
//                               webhook's name, avatar, channel, server, app),
//                               wrong token (50027), or deleted (10015)
//    GET /webhooks/:id          as the panel's bot — only when the bot has Manage
//                               Webhooks in that server, and then also who made
//                               it. Works from the ID alone; "Missing Access"
//                               still proves the webhook exists.
//  Then the channel, the server and the app through the Discord ID lookup's
//  readers (idLookup.js), and where this panel uses the webhook: its own .env,
//  the Webhooks page's list, a customer project's log/backup channel.
//  Nothing is stored.
// ─────────────────────────────────────────────────────────────────────────────
const { Routes } = require("discord.js");
const discordBus = require("./discordBus");
const idLookup = require("./idLookup");
const webhookMessages = require("./webhookMessages");
const db = require("../db");

const API = "https://discord.com/api/v10";
const CDN = "https://cdn.discordapp.com";
const TIMEOUT_MS = 10_000;
const SNOWFLAKE = /^\d{17,20}$/;
const HOST = /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/i;
// /api, /api/v10…, the ID, the token, and the GitHub / Slack-compatible endings.
const PATH = /^\/api(?:\/v\d+)?\/webhooks\/(\d{17,20})\/([\w-]{20,200})(?:\/(?:github|slack))?\/?$/;

const TYPES = { 1: "Incoming", 2: "Channel follower", 3: "Application" };

// The panel's own webhooks (CLAUDE.md §0.31). Matched by ID; the URL never leaves the server.
const ENV_HOOKS = {
    DISCORD_PANEL_LOG_WEBHOOK: "the panel log",
    DISCORD_ALERT_WEBHOOK: "customer expiry and renewal alerts",
    DISCORD_BACKUP_WEBHOOK: "the panel's hourly backups",
    DISCORD_LAVALINK_WEBHOOK: "Lavalink update reports",
};

const _err = (message, status = 400) => Object.assign(new Error(message), { status });
const codeOf = (err) => err?.code ?? err?.rawError?.code ?? null;
const statusOf = (err) => err?.status ?? err?.httpStatus ?? null;

const BAD_INPUT = "Paste a Discord webhook URL (https://discord.com/api/webhooks/…) or a webhook ID";

/**
 * What people paste → { id, token, threadId }. A bare ID is accepted (token
 * null); so is a whole `WEBHOOK_LOG=https://…` line from a .env, in quotes or not.
 */
const parseInput = (raw) => {
    const s = String(raw ?? "")
        .trim()
        .replace(/^[A-Z0-9_]+\s*=\s*/i, "")
        .replace(/^["'`<]+|["'`>]+$/g, "")
        .trim();
    if (!s) throw _err(BAD_INPUT);
    if (SNOWFLAKE.test(s)) return { id: s, token: null, threadId: null };
    let u;
    try {
        u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    } catch {
        throw _err(BAD_INPUT);
    }
    if (!HOST.test(u.hostname)) throw _err("This is not a Discord webhook URL — it must be on discord.com");
    if (u.protocol !== "https:") throw _err("A Discord webhook URL starts with https://");
    const m = PATH.exec(u.pathname);
    if (!m) throw _err(/\/webhooks\/\d+\/?$/.test(u.pathname) ? "The URL has no token after the webhook ID — paste the whole URL" : BAD_INPUT);
    const thread = u.searchParams.get("thread_id");
    return { id: m[1], token: m[2], threadId: thread && SNOWFLAKE.test(thread) ? thread : null };
};

// ── Discord ──────────────────────────────────────────────────────────────────

/**
 * The URL's own answer. fetch, not axios: an axios error carries its request,
 * and this request's path is the secret. Errors never include it.
 */
const readWithToken = async (id, token) => {
    let res;
    try {
        res = await fetch(`${API}/webhooks/${id}/${token}`, {
            headers: { "User-Agent": "DiscordBot (node, 1.0)" },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (err) {
        throw _err(err?.name === "TimeoutError" ? "Discord did not answer in time" : "Could not reach Discord", 502);
    }
    let body = null;
    try {
        body = await res.json();
    } catch {
        /* not JSON — the status says enough */
    }
    if (res.ok && body?.id) return { state: "works", hook: body };
    if (res.status === 404 || body?.code === 10015) return { state: "deleted", hook: null };
    if (res.status === 401 || body?.code === 50027) return { state: "bad-token", hook: null };
    if (res.status === 429) throw _err(`Discord is rate limiting the panel — try again in ${Math.ceil(Number(body?.retry_after) || 1)}s`, 429);
    throw _err(`Discord answered HTTP ${res.status}${body?.message ? ` (${body.message})` : ""}`, 502);
};

/** The panel bot's view: { state: found | hidden | deleted, hook }. */
const readAsBot = async (client, id) => {
    try {
        return { state: "found", hook: await client.rest.get(Routes.webhook(id)) };
    } catch (err) {
        if (codeOf(err) === 10015 || statusOf(err) === 404) return { state: "deleted", hook: null };
        // Missing Access / Missing Permissions: it exists, the bot may not read it.
        if ([50001, 50013].includes(codeOf(err)) || statusOf(err) === 403) return { state: "hidden", hook: null };
        throw err;
    }
};

// ── Shapes ───────────────────────────────────────────────────────────────────

const avatarUrl = (id, hash) =>
    hash ? `${CDN}/avatars/${id}/${hash}.${String(hash).startsWith("a_") ? "gif" : "png"}?size=128` : `${CDN}/embed/avatars/${Number((BigInt(id) >> 22n) % 6n)}.png`;

const shapeHook = (h) => ({
    name: h.name || null,
    avatarUrl: avatarUrl(h.id, h.avatar),
    type: TYPES[h.type] || `Type ${h.type}`,
    channelId: h.channel_id || null,
    guildId: h.guild_id || null,
    applicationId: h.application_id || null,
    // A channel follower posts what another server's announcement channel publishes.
    follows: h.source_channel
        ? {
              channelId: h.source_channel.id || null,
              channelName: h.source_channel.name || null,
              guildId: h.source_guild?.id || null,
              guildName: h.source_guild?.name || null,
              guildIconUrl: h.source_guild?.icon ? `${CDN}/icons/${h.source_guild.id}/${h.source_guild.icon}.png?size=64` : null,
          }
        : null,
});

// ── What the panel knows ─────────────────────────────────────────────────────

const webhookIdOf = (url) => {
    try {
        return parseInput(url).id;
    } catch {
        return null;
    }
};

/** Where this panel uses the webhook: [{ where, detail, link }]. */
const onPanel = async (id) => {
    const out = [];
    for (const [key, what] of Object.entries(ENV_HOOKS)) {
        if (process.env[key] && webhookIdOf(process.env[key]) === id) out.push({ where: `Panel .env — ${key}`, detail: `Posts ${what}`, link: null });
    }
    try {
        const w = webhookMessages.listedWebhook(id);
        if (w) {
            const at = [w.channelName && `#${w.channelName}`, w.guildName && `in ${w.guildName}`].filter(Boolean).join(" ");
            out.push({
                where: "Webhooks page",
                detail: `Listed as "${w.name}"${at ? ` (${at})` : ""}${w.usable ? "" : " — made by another app, so the panel cannot post with it"}`,
                link: "/webhooks",
            });
        }
    } catch {
        /* the list is not loaded */
    }
    try {
        const bots = (await db.find("bots", {})) || [];
        for (const b of bots) {
            for (const [kind, c] of Object.entries(b.customer?.channels || {})) {
                if (c?.webhookId === id) out.push({ where: `Project ${b.name}`, detail: `Its ${kind} channel${c.name ? ` #${c.name}` : ""} (customer project)`, link: `/bots/${b._id}` });
            }
        }
    } catch {
        /* no projects */
    }
    return out;
};

// ── Lookup ───────────────────────────────────────────────────────────────────

/**
 * Everything about a pasted webhook URL (or ID): { id, createdAt, tokenGiven,
 * state, webhook, channel, thread, server, app, creator, panel, discord }.
 * state: works | bad-token | deleted (the URL's answer), or with an ID alone
 * found | hidden | deleted | unknown (the bot's).
 * `panel: false` (staff) leaves out where this panel uses it (the panel's .env,
 * customer projects): `panel` is null.
 */
const lookup = async (raw, { panel: withPanel = true } = {}) => {
    const { id, token, threadId } = parseInput(raw);
    const { createdAt } = idLookup.decode(id);
    if (createdAt > Date.now() + 60_000) throw _err("This number is not a Discord ID: its time would be in the future");

    const client = discordBus.discordClient();
    const errors = [];
    const guard = async (what, fn) => {
        try {
            return await fn();
        } catch (err) {
            errors.push(`${what}: ${err.message}`);
            return null;
        }
    };

    const [byToken, byBot, panel] = await Promise.all([
        token ? readWithToken(id, token) : null, // its errors (network, 429) end the lookup: they say nothing about the webhook
        client ? guard("the panel's bot", () => readAsBot(client, id)) : null,
        withPanel ? onPanel(id) : null,
    ]);

    const found = byToken?.hook || byBot?.hook || null;
    const state = byToken ? byToken.state : byBot ? byBot.state : "unknown";
    const webhook = found ? shapeHook(found) : null;

    const [channel, thread, server, app] = await Promise.all([
        client && webhook?.channelId ? guard("channel", () => idLookup.findChannel(client, webhook.channelId)) : null,
        client && threadId ? guard("thread", () => idLookup.findChannel(client, threadId)) : null,
        client && webhook?.guildId ? guard("server", () => idLookup.findServer(client, webhook.guildId)) : null,
        webhook?.applicationId ? idLookup.findApp(webhook.applicationId) : null,
    ]);

    return {
        id,
        createdAt,
        tokenGiven: !!token,
        state,
        // The bot can read it although the URL's token is wrong, or it read who made it.
        botRead: byBot?.state === "found",
        webhook,
        channel: channel || (webhook?.channelId ? { id: webhook.channelId, hidden: true } : null),
        threadId,
        thread,
        server,
        app,
        creator: byBot?.hook?.user ? idLookup.shapeUser(byBot.hook.user) : null,
        panel,
        discord: { online: !!client, errors },
    };
};

module.exports = { lookup, parseInput };

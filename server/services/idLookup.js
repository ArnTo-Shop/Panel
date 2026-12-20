// ─────────────────────────────────────────────────────────────────────────────
//  Tools → Discord ID lookup: what a Discord ID is and who is behind it.
//
//  Every ID carries its creation time (a snowflake). Beyond that the panel asks
//  Discord through its own bot — a BOT token, on the panel's machine; never a
//  user token (CLAUDE.md §5: a user token used from elsewhere got revoked) —
//  and tries every kind at once, since an ID does not say what it is:
//
//    user      GET /users/:id — any user, no shared server needed: names,
//              avatar, banner, decoration, server tag, public badges
//    app       the public application endpoint, for bots (and app IDs)
//    server    the panel bot's own servers; else the preview (discoverable
//              servers); else the widget, whose "Widget Disabled" answer
//              still proves a server has that ID
//    channel   GET /channels/:id — "Missing Access" proves it exists
//
//  Plus what the panel itself knows: a buyer's orders, their projects (or the
//  project whose bot it is), reseller, supporter. Nothing is stored.
// ─────────────────────────────────────────────────────────────────────────────
const { Routes } = require("discord.js");
const discordBus = require("./discordBus");
const botTools = require("./botTools");
const buyerService = require("./buyerService");
const resellers = require("./resellerService");
const supporters = require("./supporterService");
const db = require("../db");

const SNOWFLAKE = /^\d{17,20}$/;
const DISCORD_EPOCH = 1420070400000n;
const CDN = "https://cdn.discordapp.com";

const _err = (message, status = 400) => Object.assign(new Error(message), { status });
const codeOf = (err) => err?.code ?? err?.rawError?.code ?? null;
const statusOf = (err) => err?.status ?? err?.httpStatus ?? null;

/** The parts of a snowflake: when it was made, by which worker / process, and its counter. */
const decode = (id) => {
    const n = BigInt(id);
    return {
        createdAt: Number((n >> 22n) + DISCORD_EPOCH),
        worker: Number((n >> 17n) & 31n),
        process: Number((n >> 12n) & 31n),
        increment: Number(n & 4095n),
    };
};

// public_flags → the badge names Discord shows. Nitro, boost and quest badges
// are not public flags: a bot cannot see them.
const BADGES = [
    [1 << 0, "Discord Staff"],
    [1 << 1, "Partnered Server Owner"],
    [1 << 2, "HypeSquad Events"],
    [1 << 3, "Bug Hunter"],
    [1 << 6, "HypeSquad Bravery"],
    [1 << 7, "HypeSquad Brilliance"],
    [1 << 8, "HypeSquad Balance"],
    [1 << 9, "Early Supporter"],
    [1 << 10, "Team User"],
    [1 << 14, "Bug Hunter (gold)"],
    [1 << 16, "Verified Bot"],
    [1 << 17, "Early Verified Bot Developer"],
    [1 << 18, "Moderator Programs Alumni"],
    [1 << 19, "HTTP Interactions Bot"],
    [1 << 22, "Active Developer"],
];
const SPAMMER = 1 << 20; // set by Discord on accounts it thinks spam

const animated = (hash) => (String(hash).startsWith("a_") ? "gif" : "png");

const shapeUser = (u) => {
    const flags = Number(u.public_flags) || 0;
    const legacy = u.discriminator && u.discriminator !== "0";
    const defaultIndex = legacy ? Number(u.discriminator) % 5 : Number((BigInt(u.id) >> 22n) % 6n);
    const tag = u.primary_guild?.identity_enabled && u.primary_guild?.tag ? u.primary_guild : null;
    return {
        id: u.id,
        username: u.username,
        discriminator: legacy ? u.discriminator : null,
        globalName: u.global_name || null,
        bot: !!u.bot,
        system: !!u.system,
        avatarUrl: u.avatar ? `${CDN}/avatars/${u.id}/${u.avatar}.${animated(u.avatar)}?size=256` : `${CDN}/embed/avatars/${defaultIndex}.png`,
        // 1024 wide: sharp at the page's 680px on a high-density screen.
        bannerUrl: u.banner ? `${CDN}/banners/${u.id}/${u.banner}.${animated(u.banner)}?size=1024` : null,
        accentColor: Number.isInteger(u.accent_color) ? `#${u.accent_color.toString(16).padStart(6, "0")}` : null,
        decorationUrl: u.avatar_decoration_data?.asset ? `${CDN}/avatar-decoration-presets/${u.avatar_decoration_data.asset}.png?size=160&passthrough=true` : null,
        serverTag: tag
            ? { tag: tag.tag, guildId: tag.identity_guild_id || null, badgeUrl: tag.badge && tag.identity_guild_id ? `${CDN}/guild-tag-badges/${tag.identity_guild_id}/${tag.badge}.png?size=32` : null }
            : null,
        badges: BADGES.filter(([bit]) => flags & bit).map(([, name]) => name),
        spammer: !!(flags & SPAMMER),
    };
};

const CHANNEL_TYPES = {
    0: "Text channel", 1: "DM", 2: "Voice channel", 3: "Group DM", 4: "Category", 5: "Announcement channel",
    10: "Announcement thread", 11: "Thread", 12: "Private thread", 13: "Stage channel", 14: "Directory", 15: "Forum", 16: "Media channel",
};

const iconUrl = (id, hash) => (hash ? `${CDN}/icons/${id}/${hash}.${animated(hash)}?size=128` : null);

// ── Each kind ────────────────────────────────────────────────────────────────

/** Discord's raw answer, null when the ID is not one of these, the error otherwise. */
const tryGet = async (client, route, notFound) => {
    try {
        return await client.rest.get(route);
    } catch (err) {
        if (notFound.includes(codeOf(err)) || statusOf(err) === 404) return null;
        throw err;
    }
};

const findUser = async (client, id) => {
    const u = await tryGet(client, Routes.user(id), [10013]);
    return u ? shapeUser(u) : null;
};

const findServer = async (client, id) => {
    const own = client.guilds?.cache?.get(id);
    if (own) {
        return {
            id,
            name: own.name,
            iconUrl: own.iconURL?.({ size: 128 }) || null,
            members: own.memberCount ?? null,
            online: null,
            description: own.description || null,
            features: [...(own.features || [])],
            ownerId: own.ownerId || null,
            via: "member", // the panel's bot is in it
        };
    }
    const p = await tryGet(client, Routes.guildPreview(id), [10004, 50001]).catch(() => null);
    if (p) {
        return {
            id,
            name: p.name,
            iconUrl: iconUrl(id, p.icon),
            members: p.approximate_member_count ?? null,
            online: p.approximate_presence_count ?? null,
            description: p.description || null,
            features: p.features || [],
            via: "preview",
        };
    }
    try {
        const w = await client.rest.get(Routes.guildWidgetJSON(id), { auth: false });
        return { id, name: w.name, iconUrl: null, members: null, online: w.presence_count ?? null, invite: w.instant_invite || null, via: "widget" };
    } catch (err) {
        // "Widget Disabled": the server exists, it just shows nothing.
        if (codeOf(err) === 50004) return { id, name: null, hidden: true, via: "widget" };
        if (codeOf(err) === 10004 || statusOf(err) === 404) return null;
        throw err;
    }
};

const findChannel = async (client, id) => {
    try {
        const c = await client.rest.get(Routes.channel(id));
        return {
            id,
            name: c.name || null,
            type: CHANNEL_TYPES[c.type] || `Channel type ${c.type}`,
            guildId: c.guild_id || null,
            guildName: c.guild_id ? client.guilds?.cache?.get(c.guild_id)?.name || null : null,
            topic: c.topic || null,
            nsfw: !!c.nsfw,
        };
    } catch (err) {
        if (codeOf(err) === 50001 || statusOf(err) === 403) return { id, hidden: true }; // exists, the bot cannot see it
        if (codeOf(err) === 10003 || statusOf(err) === 404) return null;
        throw err;
    }
};

const findApp = async (id) => {
    try {
        return await botTools.lookupApp(id);
    } catch {
        return null; // not an application, or a bot whose app ID differs — the user card covers it
    }
};

// ── What the panel knows ─────────────────────────────────────────────────────

const onPanel = async (id) => {
    const out = { buyer: null, projects: [], reseller: false, supporter: false };
    try {
        const p = await buyerService.profile(id, { money: false });
        out.buyer = {
            tag: p.tag || null,
            orders: p.total,
            completed: p.completed,
            pending: p.pending,
            cancelled: p.cancelled,
            rank: p.rank ?? null,
            lastOrderAt: p.history?.[0]?.orderDate ?? null,
        };
    } catch {
        /* no orders, or the orders are not on the panel */
    }
    try {
        out.reseller = !!resellers.isReseller(id);
    } catch {
        /* table not ready */
    }
    try {
        out.supporter = !!supporters.get(id);
    } catch {
        /* not a supporter */
    }
    try {
        const bots = (await db.find("bots", {})) || [];
        out.projects = bots
            .filter((b) => String(b.buyerID) === id || b.customer?.botUserId === id)
            .map((b) => ({ id: b._id, name: b.name, type: b.type || "bot", as: String(b.buyerID) === id ? "owner" : "bot" }));
    } catch {
        /* no projects */
    }
    return out;
};

// ── Lookup ───────────────────────────────────────────────────────────────────

/**
 * Everything about `rawId`: { id, snowflake, user, app, server, channel, panel, discord: { online, errors } }.
 * `panel: false` (staff — the Tools page is open to them) leaves out what the
 * panel knows (their projects are the owner's Bots page): `panel` is null.
 */
const lookup = async (rawId, { panel: withPanel = true } = {}) => {
    const id = String(rawId ?? "").trim();
    if (!SNOWFLAKE.test(id)) throw _err("A Discord ID is a number of 17–20 digits");
    const snowflake = decode(id);
    if (snowflake.createdAt > Date.now() + 60_000) throw _err("This number is not a Discord ID: its time would be in the future");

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
    const [user, server, channel, panel] = await Promise.all([
        client ? guard("user", () => findUser(client, id)) : null,
        client ? guard("server", () => findServer(client, id)) : null,
        client ? guard("channel", () => findChannel(client, id)) : null,
        withPanel ? onPanel(id) : null,
    ]);
    // A bot's application; or an application ID that is no user at all (old bots have two IDs).
    const app = user?.bot || !user ? await findApp(id) : null;

    return {
        id,
        snowflake,
        user,
        app,
        server,
        channel,
        panel,
        discord: { online: !!client, errors },
    };
};

// findServer / findChannel / findApp: also Tools → Webhook lookup (webhookLookup.js).
module.exports = { lookup, decode, shapeUser, findServer, findChannel, findApp };

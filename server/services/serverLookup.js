// ─────────────────────────────────────────────────────────────────────────────
//  Tools → Server lookup: everything Discord will say about a server, from its
//  ID, an invite link, or a link into one of its channels.
//
//  An ID alone says when the server was made. Beyond that Discord answers only
//  where the server lets it:
//    member    the panel's bot is in it — GET /guilds/:id?with_counts: nearly all
//              (owner, boosts, verification, roles, channels, emojis…)
//    preview   it is discoverable — name, description, members, online, emojis
//    widget    its widget is on — name, online count, the widget's invite, voice
//              channels. "Widget Disabled" still proves the server exists;
//              "Unknown Guild" proves no server has that ID.
//    invite    an invite to it (pasted, or the widget's own) — no login needed and
//              it works for private servers too: name, banner, description,
//              members, online, boosts, verification, vanity URL, who invited
//  The widget and the invite are read with plain fetch (no bot), so they answer
//  even when the panel's bot is offline. A server with all of these closed shows
//  only that it exists — user tokens are never used (CLAUDE.md §5).
//  Plus where this panel uses the server. Nothing is stored.
// ─────────────────────────────────────────────────────────────────────────────
const { Routes } = require("discord.js");
const discordBus = require("./discordBus");
const idLookup = require("./idLookup");
const staffService = require("./staffService");
const db = require("../db");

const API = "https://discord.com/api/v10";
const CDN = "https://cdn.discordapp.com";
const TIMEOUT_MS = 10_000;
const SNOWFLAKE = /^\d{17,20}$/;
const HOST = /^(?:(?:www|ptb|canary)\.)?discord(?:app)?\.com$/i;
const CODE = /^[a-zA-Z0-9-]{2,64}$/;
const EMOJI_SAMPLE = 40;

const VERIFICATION = ["None", "Low — verified email", "Medium — on Discord 5+ minutes", "High — member 10+ minutes", "Highest — verified phone"];
const NSFW = ["Default", "Explicit", "Safe", "Age-restricted"];
const CONTENT_FILTER = ["Off", "Members without roles", "All members"];
const CHANNEL_TYPES = { 0: "Text channel", 2: "Voice channel", 4: "Category", 5: "Announcement channel", 13: "Stage channel", 15: "Forum", 16: "Media channel" };

const _err = (message, status = 400) => Object.assign(new Error(message), { status });
const codeOf = (err) => err?.code ?? err?.rawError?.code ?? null;
const statusOf = (err) => err?.status ?? err?.httpStatus ?? null;

const BAD_INPUT = "Paste a server ID, an invite link (discord.gg/…) or a link to one of its channels";

/**
 * What people paste → { id } or { code }: an ID, discord.gg/CODE, discord.com/invite/CODE,
 * discord.com/channels/ID/…, a Discovery page (discord.com/servers/name-ID), or a bare
 * invite / vanity code.
 */
const parseInput = (raw) => {
    const s = String(raw ?? "")
        .trim()
        .replace(/^["'`<]+|["'`>]+$/g, "")
        .trim();
    if (!s) throw _err(BAD_INPUT);
    if (SNOWFLAKE.test(s)) return { id: s };
    if (CODE.test(s) && !/^\d+$/.test(s)) return { code: s };
    let u;
    try {
        u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    } catch {
        throw _err(BAD_INPUT);
    }
    const parts = u.pathname.split("/").filter(Boolean);
    if (/^(?:www\.)?discord\.(?:gg|io|me)$/i.test(u.hostname) && CODE.test(parts[0] || "")) return { code: parts[0] };
    if (!HOST.test(u.hostname)) throw _err("Not a Discord link — paste a server ID, discord.gg/… or discord.com/…");
    if (parts[0] === "invite" && CODE.test(parts[1] || "")) return { code: parts[1] };
    if (parts[0] === "channels") {
        if (parts[1] === "@me") throw _err("That link is a DM, not a server");
        if (SNOWFLAKE.test(parts[1] || "")) return { id: parts[1] };
    }
    // Discovery: /servers/<name>-<id>
    const discovery = parts[0] === "servers" && /(\d{17,20})$/.exec(parts[1] || "");
    if (discovery) return { id: discovery[1] };
    throw _err(BAD_INPUT);
};

// ── Discord ──────────────────────────────────────────────────────────────────

/** A no-login read: { status, body }. */
const call = async (pathname) => {
    let res;
    try {
        res = await fetch(`${API}${pathname}`, { headers: { "User-Agent": "DiscordBot (node, 1.0)" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
        throw _err(err?.name === "TimeoutError" ? "Discord did not answer in time" : "Could not reach Discord", 502);
    }
    let body = null;
    try {
        body = await res.json();
    } catch {
        /* not JSON */
    }
    if (res.status === 429) throw _err(`Discord is rate limiting the panel — try again in ${Math.ceil(Number(body?.retry_after) || 1)}s`, 429);
    return { status: res.status, body };
};

const imageUrl = (kind, id, hash, size = 256) => (hash ? `${CDN}/${kind}/${id}/${hash}.${String(hash).startsWith("a_") ? "gif" : "png"}?size=${size}` : null);

const shapeEmojis = (list) =>
    (list || [])
        .filter((e) => e?.id)
        .slice(0, EMOJI_SAMPLE)
        .map((e) => ({ name: e.name, url: `${CDN}/emojis/${e.id}.${e.animated ? "gif" : "png"}?size=48` }));

const boostTier = (count) => (count >= 14 ? 3 : count >= 7 ? 2 : count >= 2 ? 1 : 0);

/** The invite behind a code → its server, channel, inviter, expiry, counts. 404 when it is gone. */
const readInvite = async (code) => {
    const r = await call(`/invites/${encodeURIComponent(code)}?with_counts=true&with_expiration=true`);
    if (r.status === 404 || r.body?.code === 10006) throw _err("No invite with this code — it expired, was deleted, or never existed", 404);
    if (r.status !== 200 || !r.body) throw _err(`Discord answered HTTP ${r.status}${r.body?.message ? ` (${r.body.message})` : ""}`, 502);
    const i = r.body;
    const g = i.guild || null;
    return {
        code: i.code,
        url: `https://discord.gg/${i.code}`,
        guild: g
            ? {
                  id: g.id,
                  name: g.name,
                  iconUrl: imageUrl("icons", g.id, g.icon),
                  bannerUrl: imageUrl("banners", g.id, g.banner, 1024),
                  splashUrl: imageUrl("splashes", g.id, g.splash, 1024),
                  description: g.description || null,
                  features: g.features || [],
                  verification: Number.isInteger(g.verification_level) ? g.verification_level : null,
                  nsfw: Number.isInteger(g.nsfw_level) ? g.nsfw_level : null,
                  vanity: g.vanity_url_code || null,
                  boosts: Number.isInteger(g.premium_subscription_count) ? g.premium_subscription_count : null,
              }
            : null,
        channel: i.channel ? { id: i.channel.id, name: i.channel.name || null, type: CHANNEL_TYPES[i.channel.type] || null } : null,
        inviter: i.inviter
            ? { id: i.inviter.id, username: i.inviter.username, globalName: i.inviter.global_name || null, avatarUrl: imageUrl("avatars", i.inviter.id, i.inviter.avatar, 64) || `${CDN}/embed/avatars/0.png` }
            : null,
        members: i.approximate_member_count ?? null,
        online: i.approximate_presence_count ?? null,
        expiresAt: i.expires_at ? Date.parse(i.expires_at) : null,
    };
};

/** The widget: { open, name, online, invite, voiceChannels } / { off } / null when no server has the ID. */
const readWidget = async (id) => {
    const r = await call(`/guilds/${id}/widget.json`);
    if (r.status === 200 && r.body?.id) {
        return {
            open: true,
            name: r.body.name || null,
            online: r.body.presence_count ?? null,
            invite: r.body.instant_invite || null,
            voiceChannels: (r.body.channels || [])
                .slice()
                .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
                .map((c) => c.name)
                .filter(Boolean)
                .slice(0, 25),
        };
    }
    if (r.body?.code === 50004 || r.status === 403) return { open: false }; // Widget Disabled: the server exists
    if (r.body?.code === 10004 || r.status === 404) return null; // Unknown Guild
    throw _err(`Discord answered HTTP ${r.status}${r.body?.message ? ` (${r.body.message})` : ""}`, 502);
};

/** As a member (the panel's bot is in it): the full server, its channel count, the bot's join date. */
const readAsMember = async (client, id) => {
    const cached = client.guilds?.cache?.get(id);
    if (!cached) return null;
    const g = await client.rest.get(Routes.guild(id), { query: new URLSearchParams({ with_counts: "true" }) });
    const channels = await client.rest.get(Routes.guildChannels(id)).catch(() => null);
    return {
        name: g.name,
        iconUrl: imageUrl("icons", id, g.icon),
        bannerUrl: imageUrl("banners", id, g.banner, 1024),
        splashUrl: imageUrl("splashes", id, g.splash, 1024),
        description: g.description || null,
        features: g.features || [],
        members: g.approximate_member_count ?? cached.memberCount ?? null,
        online: g.approximate_presence_count ?? null,
        boosts: g.premium_subscription_count ?? null,
        tier: g.premium_tier ?? null,
        verification: g.verification_level ?? null,
        nsfw: g.nsfw_level ?? null,
        contentFilter: g.explicit_content_filter ?? null,
        mfa: g.mfa_level === 1,
        locale: g.preferred_locale || null,
        vanity: g.vanity_url_code || null,
        ownerId: g.owner_id || null,
        roles: Array.isArray(g.roles) ? g.roles.length : null,
        emojis: Array.isArray(g.emojis) ? g.emojis.length : null,
        stickers: Array.isArray(g.stickers) ? g.stickers.length : null,
        channels: Array.isArray(channels) ? channels.filter((c) => c.type !== 4).length : null,
        emojiSample: shapeEmojis(g.emojis),
        botJoinedAt: cached.joinedTimestamp || null,
    };
};

/** Discoverable servers: the preview. null when the server is not discoverable. */
const readPreview = async (client, id) => {
    try {
        const p = await client.rest.get(Routes.guildPreview(id));
        return {
            name: p.name,
            iconUrl: imageUrl("icons", id, p.icon),
            splashUrl: imageUrl("splashes", id, p.splash, 1024),
            description: p.description || null,
            features: p.features || [],
            members: p.approximate_member_count ?? null,
            online: p.approximate_presence_count ?? null,
            emojis: Array.isArray(p.emojis) ? p.emojis.length : null,
            stickers: Array.isArray(p.stickers) ? p.stickers.length : null,
            emojiSample: shapeEmojis(p.emojis),
        };
    } catch (err) {
        if ([10004, 50001].includes(codeOf(err)) || [403, 404].includes(statusOf(err))) return null;
        throw err;
    }
};

// ── What the panel knows ─────────────────────────────────────────────────────

const onPanel = async (client, id) => {
    const out = [];
    try {
        if (String(staffService.getSettings().guildId || "") === id) {
            out.push({ where: "Staff server", detail: "Panel Settings → Access: staff sign-in needs its Staff role; the Messages and Webhooks pages work in it", link: "/panel-manage/staff" });
        }
    } catch {
        /* staff settings not set */
    }
    const bus = process.env.PANEL_BUS_CHANNEL_ID && client?.channels?.cache?.get(process.env.PANEL_BUS_CHANNEL_ID);
    if (bus?.guildId === id) out.push({ where: "Discord bus", detail: `The panel's commands to the bots go through #${bus.name} here`, link: null });
    try {
        const bots = (await db.find("bots", {})) || [];
        const here = bots.filter((b) => Object.values(b.customer?.channels || {}).some((c) => c?.guildId === id));
        if (here.length) {
            const names = here.slice(0, 5).map((b) => b.name);
            out.push({
                where: "Customer channels",
                detail: `Log / backup channels of ${here.length} project${here.length === 1 ? "" : "s"}: ${names.join(", ")}${here.length > names.length ? "…" : ""}`,
                link: "/bots",
            });
        }
    } catch {
        /* no projects */
    }
    return out;
};

// ── Lookup ───────────────────────────────────────────────────────────────────

const first = (...vals) => vals.find((v) => v !== null && v !== undefined) ?? null;

/**
 * { id, createdAt, exists, via, server, owner, invite, widget, panel, discord }.
 * exists: true / false (Discord: Unknown Guild) / null (could not tell).
 * `panel: false` (staff) leaves out where this panel uses the server (staff
 * settings, the bus, customer projects): `panel` is null.
 */
const lookup = async (raw, { panel: withPanel = true } = {}) => {
    const input = parseInput(raw);
    const client = discordBus.discordClient();
    const errors = [];
    const guard = async (what, fn) => {
        try {
            return await fn();
        } catch (err) {
            if (err.status === 429) throw err;
            errors.push(`${what}: ${err.message}`);
            return null;
        }
    };

    // A pasted invite is the question itself: its errors end the lookup.
    let invite = null;
    let inviteFrom = null;
    if (input.code) {
        invite = await readInvite(input.code);
        if (!invite.guild) throw _err("This invite is not for a server (a group DM or a friend invite)");
        inviteFrom = "pasted";
    }
    const id = input.id || invite.guild.id;
    const { createdAt } = idLookup.decode(id);
    if (createdAt > Date.now() + 60_000) throw _err("This number is not a Discord ID: its time would be in the future");

    const [member, widget, panel] = await Promise.all([
        client ? guard("server", () => readAsMember(client, id)) : null,
        guard("widget", () => readWidget(id)),
        withPanel ? onPanel(client, id) : null,
    ]);
    const preview = client && !member ? await guard("preview", () => readPreview(client, id)) : null;

    // The widget's own invite, when none was pasted: it opens the rest.
    if (!invite && widget?.invite) {
        const code = /([a-zA-Z0-9-]+)\/?$/.exec(widget.invite)?.[1];
        invite = code ? await guard("the widget's invite", () => readInvite(code)) : null;
        if (invite?.guild?.id !== id) invite = null;
        else inviteFrom = "widget";
    }
    const ig = invite?.guild || null;

    const owner = client && member?.ownerId ? await guard("owner", async () => idLookup.shapeUser(await client.rest.get(Routes.user(member.ownerId)))) : null;

    const boosts = first(member?.boosts, ig?.boosts);
    const verification = first(member?.verification, ig?.verification);
    const nsfw = first(member?.nsfw, ig?.nsfw);
    const features = [...new Set([...(member?.features || []), ...(preview?.features || []), ...(ig?.features || [])])].sort();
    const name = first(member?.name, preview?.name, ig?.name, widget?.name);

    const exists = member || preview || widget || invite ? true : widget === null && !errors.some((e) => e.startsWith("widget")) ? false : null;

    return {
        id,
        createdAt,
        exists,
        via: { member: !!member, preview: !!preview, widget: widget ? (widget.open ? "open" : "off") : null, invite: inviteFrom },
        server: exists
            ? {
                  name,
                  iconUrl: first(member?.iconUrl, preview?.iconUrl, ig?.iconUrl),
                  bannerUrl: first(member?.bannerUrl, ig?.bannerUrl),
                  splashUrl: first(member?.splashUrl, preview?.splashUrl, ig?.splashUrl),
                  description: first(member?.description, preview?.description, ig?.description),
                  features,
                  vanity: first(member?.vanity, ig?.vanity),
                  members: first(member?.members, preview?.members, invite?.members),
                  online: first(member?.online, preview?.online, invite?.online, widget?.online),
                  boosts,
                  tier: first(member?.tier, boosts === null ? null : boostTier(boosts)),
                  verification: verification === null ? null : VERIFICATION[verification] || `Level ${verification}`,
                  nsfw: nsfw === null ? null : NSFW[nsfw] || `Level ${nsfw}`,
                  contentFilter: member?.contentFilter === null || member?.contentFilter === undefined ? null : CONTENT_FILTER[member.contentFilter] || null,
                  mfa: member ? member.mfa : null,
                  locale: member?.locale || null,
                  roles: member?.roles ?? null,
                  channels: member?.channels ?? null,
                  emojis: first(member?.emojis, preview?.emojis),
                  stickers: first(member?.stickers, preview?.stickers),
                  emojiSample: member?.emojiSample || preview?.emojiSample || [],
                  botJoinedAt: member?.botJoinedAt || null,
              }
            : null,
        owner,
        invite: invite ? { code: invite.code, url: invite.url, vanity: !!ig?.vanity && ig.vanity === invite.code, channel: invite.channel, inviter: invite.inviter, expiresAt: invite.expiresAt } : null,
        widget: widget?.open ? { online: widget.online, invite: widget.invite, voiceChannels: widget.voiceChannels } : null,
        panel,
        discord: { online: !!client, errors },
    };
};

module.exports = { lookup, parseInput };
